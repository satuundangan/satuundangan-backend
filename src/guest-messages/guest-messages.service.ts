import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { IsNull, Repository } from 'typeorm';
import { randomBytes } from 'crypto';
import { slugify } from 'transliteration';
import { GuestMessage } from './guest-message.entity';
import { CreateGuestMessageDto } from './dto/create-guest-message.dto';
import { Invitation } from '../invitation/invitation.entity';
import { Guest } from '../dashboard-user/guest/guest.entity';
import * as xss from 'xss';

/** Guest group for RSVPs that arrived through the public (non-personal) link. */
export const PUBLIC_RSVP_GUEST_GROUP = 'RSVP Umum';

export interface AdminGuestMessagesQuery {
  invitationId?: number;
  status?: string;
  search?: string;
  page?: number;
  limit?: number;
}

@Injectable()
export class GuestMessagesService {
  private readonly logger = new Logger(GuestMessagesService.name);

  constructor(
    @InjectRepository(GuestMessage)
    private readonly guestMessageRepo: Repository<GuestMessage>,

    @InjectRepository(Invitation)
    private readonly invitationRepo: Repository<Invitation>,
    @InjectRepository(Guest)
    private readonly guestRepo: Repository<Guest>,
  ) {}

  async verifyOwnerOrAdmin(
    invitationId: number,
    user: { id: number; isAdmin: boolean },
  ): Promise<void> {
    if (user.isAdmin) return;
    const invitation = await this.invitationRepo.findOne({
      where: { id: invitationId },
      relations: ['user'],
    });
    if (!invitation) {
      throw new NotFoundException('Invitation not found');
    }
    if (invitation.user?.id !== user.id) {
      throw new ForbiddenException(
        'You are not allowed to view messages for this invitation',
      );
    }
  }

  async create(dto: CreateGuestMessageDto): Promise<GuestMessage> {
    const invitation = await this.invitationRepo.findOne({
      where: { id: dto.invitationId },
    });

    if (!invitation) {
      throw new NotFoundException('Invitation not found');
    }

    if (!invitation.isPublished) {
      throw new ForbiddenException(
        'Undangan belum aktif atau masih dalam status draft',
      );
    }

    let guest: Guest | null = null;

    if (dto.guestId) {
      guest = await this.guestRepo.findOne({
        where: { id: dto.guestId, invitation: { id: dto.invitationId } },
      });
    } else if (dto.guestSlug) {
      const cleanSlug = dto.guestSlug.trim();
      guest = await this.guestRepo.findOne({
        where: [
          { accessToken: cleanSlug, invitation: { id: dto.invitationId } },
          { slug: cleanSlug, invitation: { id: dto.invitationId } },
        ],
      });
    }

    const rawSong = typeof dto.songRequest === 'string' ? dto.songRequest.trim() : '';
    const songRequest = rawSong ? xss.filterXSS(rawSong).slice(0, 180) : null;
    const guestName = xss.filterXSS(dto.guestName);

    // RSVP from the public link (no personal token): put it in the guest list too,
    // so the owner sees it there. A failure here must never block the RSVP itself.
    let guestSynced = false;
    if (!guest && !dto.guestId && !dto.guestSlug) {
      try {
        guest = await this.findOrCreatePublicGuest(invitation, guestName, dto);
        guestSynced = true;
      } catch (err) {
        this.logger.warn(
          `Public RSVP could not be added to the guest list (invitation ${invitation.id}): ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
        guest = null;
      }
    }

    const guestMessage = this.guestMessageRepo.create({
      guestName,
      message: xss.filterXSS(dto.message),
      rsvpStatus: dto.rsvpStatus,
      totalGuests: dto.totalGuests,
      songRequest,
      status: 'published',
      invitation,
      guest: guest ?? null,
    });

    const saved = await this.guestMessageRepo.save(guestMessage);

    // sync RSVP status on guest if linked (already done for auto-created/matched public guests)
    if (guest && !guestSynced) {
      guest.rsvpStatus = dto.rsvpStatus;
      guest.pax = dto.rsvpStatus === 'hadir' ? dto.totalGuests : 0;
      await this.guestRepo.save(guest);
    }

    return saved;
  }

  /**
   * Public-link RSVP -> guest list. Reuses a guest with the same name (case-insensitive,
   * whitespace-normalised) within the invitation; otherwise creates one. The latest RSVP wins.
   */
  private async findOrCreatePublicGuest(
    invitation: Invitation,
    guestName: string,
    dto: CreateGuestMessageDto,
  ): Promise<Guest> {
    const name = guestName.replace(/\s+/g, ' ').trim().slice(0, 255);
    if (!name) throw new Error('empty guest name');

    const rsvpStatus = dto.rsvpStatus;
    const pax = dto.rsvpStatus === 'hadir' ? dto.totalGuests : 0;

    const existing = await this.guestRepo.findOne({
      where: { name, invitation: { id: invitation.id } },
    });
    if (existing) {
      existing.rsvpStatus = rsvpStatus;
      existing.pax = pax;
      return this.guestRepo.save(existing);
    }

    const baseSlug = slugify(name.toLowerCase()) || 'tamu';
    let slug = baseSlug;
    for (let counter = 1; counter < 1000; counter++) {
      const taken = await this.guestRepo.findOne({
        where: { slug, invitation: { id: invitation.id } },
      });
      if (!taken) break;
      slug = `${baseSlug}-${counter}`;
    }

    const created = this.guestRepo.create({
      name,
      slug,
      accessToken: randomBytes(24).toString('base64url'),
      group: PUBLIC_RSVP_GUEST_GROUP,
      rsvpStatus,
      pax,
      invitation,
    });
    return this.guestRepo.save(created);
  }

  async findByInvitationId(invitationId: number): Promise<GuestMessage[]> {
    return this.guestMessageRepo.find({
      where: [
        { invitation: { id: invitationId }, status: 'published' },
        { invitation: { id: invitationId }, status: IsNull() },
      ],
      order: { createdAt: 'DESC' },
    });
  }

  /**
   * Wishes shown on the public invitation page. Only published messages, and only
   * the fields a guest may see: no guest link, token or invitation internals.
   */
  async findPublicByInvitationId(
    invitationId: number,
  ): Promise<
    Pick<
      GuestMessage,
      'id' | 'guestName' | 'message' | 'rsvpStatus' | 'totalGuests' | 'createdAt'
    >[]
  > {
    const invitation = await this.invitationRepo.findOne({
      where: { id: invitationId },
    });

    if (!invitation) {
      throw new NotFoundException('Invitation not found');
    }

    if (!invitation.isPublished) {
      throw new ForbiddenException(
        'Undangan belum aktif atau masih dalam status draft',
      );
    }

    const messages = await this.guestMessageRepo.find({
      where: [
        { invitation: { id: invitationId }, status: 'published' },
        { invitation: { id: invitationId }, status: IsNull() },
      ],
      order: { createdAt: 'DESC' },
      take: 200,
    });
    return messages.map((m) => ({
      id: m.id,
      guestName: m.guestName,
      message: m.message,
      rsvpStatus: m.rsvpStatus,
      totalGuests: m.totalGuests,
      createdAt: m.createdAt,
    }));
  }

  async getAll(): Promise<GuestMessage[]> {
    const messages = await this.guestMessageRepo.find({
      order: { createdAt: 'DESC' },
    });
    if (!messages.length) {
      throw new NotFoundException('No guest messages found');
    }
    return messages;
  }

  async getGuestDrilldown(
    invitationId: number,
    user: { id: number; isAdmin: boolean },
  ) {
    await this.verifyOwnerOrAdmin(invitationId, user);

    const [guests, messages] = await Promise.all([
      this.guestRepo.find({
        where: { invitation: { id: invitationId } },
      }),
      this.guestMessageRepo.find({
        where: { invitation: { id: invitationId } },
        order: { createdAt: 'DESC' },
      }),
    ]);

    const totalGuests = guests.length;
    const sentCount = guests.filter(
      (g) =>
        g.statusSend !== null &&
        g.statusSend !== undefined &&
        String(g.statusSend).trim() !== '',
    ).length;

    const openedCount = guests.filter(
      (g) =>
        g.firstVisitAt !== null || (g.visitCount !== null && g.visitCount > 0),
    ).length;

    const respondedCount = guests.filter((g) =>
      ['hadir', 'tidak', 'ragu'].includes(
        String(g.rsvpStatus || '').toLowerCase(),
      ),
    ).length;

    const totalPax = guests
      .filter((g) => String(g.rsvpStatus || '').toLowerCase() === 'hadir')
      .reduce((sum, g) => sum + (Number(g.pax) || 1), 0);

    const wishesSummary = {
      total: messages.length,
      published: messages.filter(
        (m) => !m.status || m.status === 'published',
      ).length,
      hidden: messages.filter((m) => m.status === 'hidden').length,
      flaggedSpam: messages.filter((m) => m.status === 'flagged_spam').length,
    };

    return {
      invitationId,
      totalGuests,
      sentCount,
      openedCount,
      respondedCount,
      totalPax,
      wishesSummary,
      messages,
    };
  }

  async moderateMessage(
    id: number,
    status: string,
    user: { id: number; isAdmin: boolean },
  ): Promise<GuestMessage> {
    const allowed = ['published', 'hidden', 'flagged_spam'];
    if (!allowed.includes(status)) {
      throw new BadRequestException(
        `Status moderasi tidak valid. Pilihan: ${allowed.join(', ')}`,
      );
    }

    const message = await this.guestMessageRepo.findOne({
      where: { id },
      relations: ['invitation', 'invitation.user'],
    });

    if (!message) {
      throw new NotFoundException('Guest message not found');
    }

    if (!user.isAdmin && message.invitation?.user?.id !== user.id) {
      throw new ForbiddenException(
        'You are not allowed to moderate this message',
      );
    }

    message.status = status;
    return this.guestMessageRepo.save(message);
  }

  async adminGetMessages(query: AdminGuestMessagesQuery = {}) {
    const page = Math.max(1, Number(query.page) || 1);
    const limit = Math.max(1, Math.min(100, Number(query.limit) || 20));

    const qb = this.guestMessageRepo
      .createQueryBuilder('gm')
      .leftJoinAndSelect('gm.invitation', 'invitation')
      .leftJoinAndSelect('gm.guest', 'guest');

    if (query.invitationId) {
      qb.andWhere('invitation.id = :invitationId', {
        invitationId: Number(query.invitationId),
      });
    }

    if (query.status) {
      qb.andWhere('gm.status = :status', { status: query.status });
    }

    if (query.search) {
      qb.andWhere('(gm.guestName LIKE :search OR gm.message LIKE :search)', {
        search: `%${query.search}%`,
      });
    }

    qb.orderBy('gm.createdAt', 'DESC');
    qb.skip((page - 1) * limit).take(limit);

    const [data, total] = await qb.getManyAndCount();

    return {
      data,
      total,
      page,
      limit,
      totalPages: Math.ceil(total / limit),
    };
  }

  async delete(
    id: number,
    user: { id: number; isAdmin: boolean },
  ): Promise<void> {
    const message = await this.guestMessageRepo.findOne({
      where: { id },
      relations: ['invitation', 'invitation.user', 'guest'],
    });

    if (!message) {
      throw new NotFoundException('Guest message not found');
    }

    if (!user.isAdmin && message.invitation?.user?.id !== user.id) {
      throw new ForbiddenException(
        'You are not allowed to delete this message',
      );
    }

    // PENTING: Jangan ubah guest.rsvpStatus jika pesan dihapus (pertahankan data RSVP tamu).
    await this.guestMessageRepo.remove(message);
  }

  async getSongRequestsByInvitationId(
    invitationId: number,
    user: { id: number; isAdmin: boolean },
  ) {
    await this.verifyOwnerOrAdmin(invitationId, user);

    const rows = await this.guestMessageRepo.find({
      where: { invitation: { id: invitationId } },
      order: { createdAt: 'DESC' },
    });

    const items = rows
      .filter((r) => Boolean(r.songRequest && r.songRequest.trim()))
      .map((r) => ({
        id: r.id,
        guestName: r.guestName,
        songRequest: r.songRequest!.trim(),
        createdAt: r.createdAt,
      }));

    const groupedMap = new Map<
      string,
      { songRequest: string; count: number; guests: string[] }
    >();

    for (const item of items) {
      const key = item.songRequest.toLowerCase();
      const existing = groupedMap.get(key);
      if (existing) {
        existing.count += 1;
        if (item.guestName && !existing.guests.includes(item.guestName)) {
          existing.guests.push(item.guestName);
        }
      } else {
        groupedMap.set(key, {
          songRequest: item.songRequest,
          count: 1,
          guests: item.guestName ? [item.guestName] : [],
        });
      }
    }

    const songs = Array.from(groupedMap.values()).sort(
      (a, b) => b.count - a.count || a.songRequest.localeCompare(b.songRequest),
    );

    return {
      invitationId,
      totalRequests: items.length,
      songs,
      items,
    };
  }
}
