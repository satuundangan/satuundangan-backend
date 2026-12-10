#!/usr/bin/env node
/**
 * One-off backfill: public-link RSVPs (guest_messages.guest_id IS NULL) -> guest list.
 *
 * Since the fix in GuestMessagesService.create(), new public RSVPs create/link a Guest row
 * automatically. This script does the same for RSVPs that were submitted before the fix.
 *
 * Rules (mirror the service):
 *  - only published messages (status 'published' or NULL); hidden / flagged_spam are skipped
 *  - guests are matched by case-insensitive, whitespace-normalised name within the invitation
 *  - the LATEST message per name decides rsvp_status / pax (hadir -> totalGuests, else 0)
 *  - no match -> new guest in group "RSVP Umum" (unique slug + access token)
 *  - match -> messages are linked; an existing guest's RSVP is only filled in when it is still
 *    'belum' / empty (never overwrites a status the guest or owner already set)
 *
 * Usage (DB settings come from DB_HOST / DB_PORT / DB_USERNAME / DB_PASSWORD / DB_NAME):
 *   node scripts/backfill-public-rsvp-guests.js                       # dry run, all invitations
 *   node scripts/backfill-public-rsvp-guests.js --invitation=34       # dry run, one invitation
 *   node scripts/backfill-public-rsvp-guests.js --invitation=34 --apply
 *   add --show-names to print full guest names (default masks them)
 *
 * Dry run is the default and never writes. --apply runs in ONE transaction (rolled back on error).
 * Idempotent: re-running only touches messages that are still unlinked.
 */
const crypto = require('crypto');

try {
  require('dotenv').config({ path: '.env.local' });
  require('dotenv').config();
} catch {
  /* env already provided (e.g. inside the api container) */
}

const mysql = require('mysql2/promise');

let slugify;
try {
  ({ slugify } = require('transliteration'));
} catch {
  slugify = (s) =>
    String(s)
      .normalize('NFKD')
      .replace(/[^\w\s-]/g, '')
      .trim()
      .replace(/[\s_]+/g, '-');
}

const GROUP = 'RSVP Umum';
const args = process.argv.slice(2);
const APPLY = args.includes('--apply');
const SHOW_NAMES = args.includes('--show-names');
const invArg = args.find((a) => a.startsWith('--invitation='));
const ONLY_INVITATION = invArg ? Number(invArg.split('=')[1]) : null;
if (invArg && !Number.isInteger(ONLY_INVITATION)) {
  console.error('--invitation must be an integer id');
  process.exit(2);
}

const normalize = (s) => String(s || '').replace(/\s+/g, ' ').trim().toLowerCase();
const cleanName = (s) => String(s || '').replace(/\s+/g, ' ').trim().slice(0, 255);
const mask = (s) => (SHOW_NAMES ? s : `${s.slice(0, 2)}${'*'.repeat(Math.max(1, s.length - 2))}`);

async function assertColumns(conn, table, cols) {
  const [rows] = await conn.query(`SHOW COLUMNS FROM \`${table}\``);
  const have = new Set(rows.map((r) => r.Field));
  const missing = cols.filter((c) => !have.has(c));
  if (missing.length) {
    throw new Error(`Table ${table} is missing columns: ${missing.join(', ')} (have: ${[...have].join(', ')})`);
  }
}

async function main() {
  const conn = await mysql.createConnection({
    host: process.env.DB_HOST,
    port: Number(process.env.DB_PORT) || 3306,
    user: process.env.DB_USERNAME,
    password: process.env.DB_PASSWORD,
    database: process.env.DB_NAME,
  });

  console.log(`DB: ${process.env.DB_NAME} @ ${process.env.DB_HOST}:${process.env.DB_PORT || 3306}`);
  console.log(
    `Mode: ${APPLY ? 'APPLY (writes!)' : 'DRY RUN (no writes)'}` +
      (ONLY_INVITATION ? `, invitation ${ONLY_INVITATION}` : ', all invitations'),
  );

  await assertColumns(conn, 'guest_messages', [
    'id', 'invitationId', 'guestName', 'rsvpStatus', 'totalGuests', 'status', 'created_at', 'guest_id',
  ]);
  await assertColumns(conn, 'guest', [
    'id', 'name', 'slug', 'access_token', 'group', 'rsvp_status', 'pax', 'invitation_id',
  ]);

  const params = [];
  let where = `guest_id IS NULL AND (status = 'published' OR status IS NULL)`;
  if (ONLY_INVITATION) {
    where += ' AND invitationId = ?';
    params.push(ONLY_INVITATION);
  }
  const [msgs] = await conn.query(
    `SELECT id, invitationId, guestName, rsvpStatus, totalGuests, created_at
       FROM guest_messages WHERE ${where}
      ORDER BY invitationId, created_at, id`,
    params,
  );

  const [skipped] = await conn.query(
    `SELECT COUNT(*) AS n FROM guest_messages
      WHERE guest_id IS NULL AND status NOT IN ('published') AND status IS NOT NULL` +
      (ONLY_INVITATION ? ' AND invitationId = ?' : ''),
    ONLY_INVITATION ? [ONLY_INVITATION] : [],
  );

  console.log(`Unlinked published messages: ${msgs.length} (skipped hidden/spam: ${skipped[0].n})`);
  if (!msgs.length) {
    await conn.end();
    return;
  }

  // invitation -> normalised name -> messages (chronological)
  const byInvitation = new Map();
  for (const m of msgs) {
    const key = normalize(m.guestName);
    if (!key) continue;
    if (!byInvitation.has(m.invitationId)) byInvitation.set(m.invitationId, new Map());
    const names = byInvitation.get(m.invitationId);
    if (!names.has(key)) names.set(key, []);
    names.get(key).push(m);
  }

  const plan = []; // { invitationId, key, display, msgIds, action, guestId?, rsvp, pax }
  for (const [invitationId, names] of byInvitation) {
    const [guests] = await conn.query(
      'SELECT id, name, slug, rsvp_status, pax FROM guest WHERE invitation_id = ? ORDER BY id',
      [invitationId],
    );
    const slugs = new Set(guests.map((g) => g.slug));
    const byName = new Map();
    for (const g of guests) if (!byName.has(normalize(g.name))) byName.set(normalize(g.name), g);

    for (const [key, list] of names) {
      const latest = list[list.length - 1];
      const rsvp = latest.rsvpStatus;
      const pax = rsvp === 'hadir' ? Number(latest.totalGuests) || 0 : 0;
      const display = cleanName(latest.guestName);
      const existing = byName.get(key);
      const msgIds = list.map((m) => m.id);

      if (existing) {
        const unanswered = !existing.rsvp_status || existing.rsvp_status === 'belum';
        plan.push({
          invitationId, key, display, msgIds, rsvp, pax,
          action: unanswered ? 'link+fill' : 'link-only',
          guestId: existing.id,
        });
      } else {
        const base = slugify(display.toLowerCase()) || 'tamu';
        let slug = base;
        for (let i = 1; slugs.has(slug); i++) slug = `${base}-${i}`;
        slugs.add(slug);
        plan.push({ invitationId, key, display, msgIds, rsvp, pax, action: 'create', slug });
      }
    }
  }

  const count = (a) => plan.filter((p) => p.action === a).length;
  console.log('\nPlan:');
  for (const p of plan) {
    console.log(
      `  inv ${p.invitationId}  ${mask(p.display).padEnd(24)} ${String(p.rsvp).padEnd(6)} pax=${String(p.pax).padEnd(3)} ` +
        `msgs=${p.msgIds.length}  -> ${p.action}${p.guestId ? ` (guest ${p.guestId})` : ''}`,
    );
  }
  const hadirPax = plan.filter((p) => p.rsvp === 'hadir').reduce((s, p) => s + p.pax, 0);
  console.log(
    `\nSummary: ${plan.length} guests | create=${count('create')} link+fill=${count('link+fill')} ` +
      `link-only=${count('link-only')} | messages to link=${plan.reduce((s, p) => s + p.msgIds.length, 0)} | hadir pax=${hadirPax}`,
  );

  if (!APPLY) {
    console.log('\nDry run only. Re-run with --apply to write.');
    await conn.end();
    return;
  }

  await conn.beginTransaction();
  try {
    for (const p of plan) {
      let guestId = p.guestId;
      if (p.action === 'create') {
        const [res] = await conn.query(
          'INSERT INTO guest (name, slug, access_token, `group`, rsvp_status, pax, invitation_id) VALUES (?,?,?,?,?,?,?)',
          [p.display, p.slug, crypto.randomBytes(24).toString('base64url'), GROUP, p.rsvp, p.pax, p.invitationId],
        );
        guestId = res.insertId;
      } else if (p.action === 'link+fill') {
        await conn.query('UPDATE guest SET rsvp_status = ?, pax = ? WHERE id = ?', [p.rsvp, p.pax, guestId]);
      }
      await conn.query('UPDATE guest_messages SET guest_id = ? WHERE id IN (?) AND guest_id IS NULL', [
        guestId,
        p.msgIds,
      ]);
    }
    await conn.commit();
  } catch (err) {
    await conn.rollback();
    throw err;
  }

  const [left] = await conn.query(`SELECT COUNT(*) AS n FROM guest_messages WHERE ${where}`, params);
  console.log(`\nApplied. Unlinked published messages remaining: ${left[0].n}`);
  await conn.end();
}

main().catch((err) => {
  console.error('Backfill failed:', err.message);
  process.exit(1);
});
