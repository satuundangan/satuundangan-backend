import { ForbiddenException, NotFoundException } from '@nestjs/common';
import {
  GuestMessagesService,
  PUBLIC_RSVP_GUEST_GROUP,
} from './guest-messages.service';

describe('GuestMessagesService personal RSVP', () => {
  const invitation = { id: 10, isPublished: true };
  const guest = {
    id: 20,
    accessToken: 'private-token',
    slug: 'named-guest',
    rsvpStatus: 'belum',
    pax: 1,
  };

  const invitationRepo = { findOne: jest.fn() };
  const guestRepo = { findOne: jest.fn(), save: jest.fn(), create: jest.fn() };
  const guestMessageRepo = { create: jest.fn(), save: jest.fn() };

  const service = new GuestMessagesService(
    guestMessageRepo as never,
    invitationRepo as never,
    guestRepo as never,
  );

  beforeEach(() => {
    jest.resetAllMocks();
    invitationRepo.findOne.mockResolvedValue(invitation);
    guestRepo.findOne.mockResolvedValue({ ...guest });
    guestRepo.create.mockImplementation((value: unknown) => ({ ...(value as object) }));
    guestRepo.save.mockImplementation((value: unknown) => Promise.resolve(value));
    guestMessageRepo.create.mockImplementation((value: unknown) => value);
    guestMessageRepo.save.mockImplementation((value: unknown) => Promise.resolve(value));
  });

  it('matches a personal access token within the invitation and syncs status and pax', async () => {
    await service.create({
      invitationId: 10,
      guestName: 'Tamu Contoh',
      message: 'Selamat!',
      rsvpStatus: 'hadir',
      totalGuests: 2,
      guestSlug: 'private-token',
    });

    expect(guestRepo.findOne).toHaveBeenCalledWith({
      where: [
        { accessToken: 'private-token', invitation: { id: 10 } },
        { slug: 'private-token', invitation: { id: 10 } },
      ],
    });
    expect(guestRepo.save).toHaveBeenCalledWith(
      expect.objectContaining({ rsvpStatus: 'hadir', pax: 2 }),
    );
  });

  it('syncs a non-attending personal RSVP with zero guests', async () => {
    await service.create({
      invitationId: 10,
      guestName: 'Tamu Contoh',
      message: 'Mohon maaf, tidak dapat hadir.',
      rsvpStatus: 'tidak',
      totalGuests: 0,
      guestSlug: 'private-token',
    });

    expect(guestRepo.save).toHaveBeenCalledWith(
      expect.objectContaining({ rsvpStatus: 'tidak', pax: 0 }),
    );
  });

  describe('public-link RSVP (no personal token)', () => {
    const publicDto = {
      invitationId: 10,
      guestName: 'Tamu  Publik',
      message: 'Selamat!',
      rsvpStatus: 'hadir',
      totalGuests: 3,
    };

    it('creates a guest in the guest list and links the message to it', async () => {
      guestRepo.findOne.mockResolvedValue(null); // no name match, slug free

      await service.create(publicDto);

      expect(guestRepo.findOne).toHaveBeenNthCalledWith(1, {
        where: { name: 'Tamu Publik', invitation: { id: 10 } },
      });
      expect(guestRepo.create).toHaveBeenCalledWith(
        expect.objectContaining({
          name: 'Tamu Publik',
          slug: 'tamu-publik',
          group: PUBLIC_RSVP_GUEST_GROUP,
          rsvpStatus: 'hadir',
          pax: 3,
          invitation,
          accessToken: expect.any(String),
        }),
      );
      expect(guestRepo.save).toHaveBeenCalledTimes(1);
      expect(guestMessageRepo.create).toHaveBeenCalledWith(
        expect.objectContaining({
          guest: expect.objectContaining({ name: 'Tamu Publik' }),
        }),
      );
    });

    it('reuses an existing guest with the same name and updates RSVP and pax', async () => {
      const existing = { id: 30, name: 'Tamu Publik', rsvpStatus: 'belum', pax: 1 };
      guestRepo.findOne.mockResolvedValue(existing);

      await service.create(publicDto);

      expect(guestRepo.create).not.toHaveBeenCalled();
      expect(guestRepo.save).toHaveBeenCalledTimes(1);
      expect(guestRepo.save).toHaveBeenCalledWith(
        expect.objectContaining({ id: 30, rsvpStatus: 'hadir', pax: 3 }),
      );
      expect(guestMessageRepo.create).toHaveBeenCalledWith(
        expect.objectContaining({ guest: expect.objectContaining({ id: 30 }) }),
      );
    });

    it('stores a non-attending public RSVP with zero pax', async () => {
      guestRepo.findOne.mockResolvedValue(null);

      await service.create({ ...publicDto, rsvpStatus: 'tidak', totalGuests: 0 });

      expect(guestRepo.create).toHaveBeenCalledWith(
        expect.objectContaining({ rsvpStatus: 'tidak', pax: 0 }),
      );
    });

    it('picks a unique slug when the base slug is already taken', async () => {
      guestRepo.findOne
        .mockResolvedValueOnce(null) // no name match
        .mockResolvedValueOnce({ id: 31, slug: 'tamu-publik' }) // base slug taken
        .mockResolvedValueOnce(null); // tamu-publik-1 free

      await service.create(publicDto);

      expect(guestRepo.create).toHaveBeenCalledWith(
        expect.objectContaining({ slug: 'tamu-publik-1' }),
      );
    });

    it('still saves the RSVP (unlinked) when the guest list sync fails', async () => {
      guestRepo.findOne.mockResolvedValue(null);
      guestRepo.save.mockRejectedValueOnce(new Error('db down'));

      await expect(service.create(publicDto)).resolves.toBeDefined();

      expect(guestMessageRepo.save).toHaveBeenCalledTimes(1);
      expect(guestMessageRepo.create).toHaveBeenCalledWith(
        expect.objectContaining({ guest: null }),
      );
    });

    it('does not auto-create a guest when a personal token was supplied but is unknown', async () => {
      guestRepo.findOne.mockResolvedValue(null);

      await service.create({ ...publicDto, guestSlug: 'stale-token' });

      expect(guestRepo.create).not.toHaveBeenCalled();
      expect(guestRepo.save).not.toHaveBeenCalled();
      expect(guestMessageRepo.create).toHaveBeenCalledWith(
        expect.objectContaining({ guest: null }),
      );
    });
  });

  it('throws ForbiddenException when invitation is not published (draft status)', async () => {
    invitationRepo.findOne.mockResolvedValue({ id: 10, isPublished: false });

    await expect(
      service.create({
        invitationId: 10,
        guestName: 'Tamu',
        message: 'Selamat!',
        rsvpStatus: 'hadir',
        totalGuests: 1,
      }),
    ).rejects.toThrow(
      new ForbiddenException('Undangan belum aktif atau masih dalam status draft'),
    );
  });
});

describe('GuestMessagesService delete', () => {
  const mockMessage = {
    id: 1,
    guestName: 'Tamu Contoh',
    message: 'Selamat!',
    rsvpStatus: 'hadir',
    totalGuests: 2,
    invitation: {
      id: 10,
      user: { id: 100 },
    },
    guest: {
      id: 20,
      rsvpStatus: 'hadir',
      pax: 2,
    },
  };

  const invitationRepo = { findOne: jest.fn() };
  const guestRepo = { findOne: jest.fn(), save: jest.fn() };
  const guestMessageRepo = {
    create: jest.fn(),
    save: jest.fn(),
    findOne: jest.fn(),
    remove: jest.fn(),
  };

  const service = new GuestMessagesService(
    guestMessageRepo as never,
    invitationRepo as never,
    guestRepo as never,
  );

  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('Case 1: Pemilik undangan berhasil menghapus ucapan', async () => {
    const message = { ...mockMessage, guest: { ...mockMessage.guest } };
    guestMessageRepo.findOne.mockResolvedValue(message);
    guestMessageRepo.remove.mockResolvedValue(message);

    const ownerUser = { id: 100, isAdmin: false };
    await service.delete(1, ownerUser);

    expect(guestMessageRepo.findOne).toHaveBeenCalledWith({
      where: { id: 1 },
      relations: ['invitation', 'invitation.user', 'guest'],
    });
    expect(guestMessageRepo.remove).toHaveBeenCalledWith(message);
  });

  it('Case 2: Admin berhasil menghapus ucapan milik siapa saja', async () => {
    const message = { ...mockMessage, guest: { ...mockMessage.guest } };
    guestMessageRepo.findOne.mockResolvedValue(message);
    guestMessageRepo.remove.mockResolvedValue(message);

    const adminUser = { id: 999, isAdmin: true };
    await service.delete(1, adminUser);

    expect(guestMessageRepo.remove).toHaveBeenCalledWith(message);
  });

  it('Case 3: Bukan pemilik dan bukan admin mendapat ForbiddenException', async () => {
    const message = { ...mockMessage, guest: { ...mockMessage.guest } };
    guestMessageRepo.findOne.mockResolvedValue(message);

    const nonOwnerUser = { id: 200, isAdmin: false };
    await expect(service.delete(1, nonOwnerUser)).rejects.toThrow(
      ForbiddenException,
    );
    await expect(service.delete(1, nonOwnerUser)).rejects.toThrow(
      'You are not allowed to delete this message',
    );
    expect(guestMessageRepo.remove).not.toHaveBeenCalled();
  });

  it('Case 4: Pesan tidak ditemukan mendapat NotFoundException', async () => {
    guestMessageRepo.findOne.mockResolvedValue(null);

    const user = { id: 100, isAdmin: false };
    await expect(service.delete(999, user)).rejects.toThrow(
      NotFoundException,
    );
    await expect(service.delete(999, user)).rejects.toThrow(
      'Guest message not found',
    );
    expect(guestMessageRepo.remove).not.toHaveBeenCalled();
  });

  it('Case 5: RSVP status pada relasi guest tetap tidak berubah', async () => {
    const guestObj = { ...mockMessage.guest, rsvpStatus: 'hadir', pax: 2 };
    const message = {
      ...mockMessage,
      guest: guestObj,
    };
    guestMessageRepo.findOne.mockResolvedValue(message);
    guestMessageRepo.remove.mockResolvedValue(message);

    const ownerUser = { id: 100, isAdmin: false };
    await service.delete(1, ownerUser);

    expect(guestObj.rsvpStatus).toBe('hadir');
    expect(guestObj.pax).toBe(2);
    expect(guestRepo.save).not.toHaveBeenCalled();
    expect(guestMessageRepo.remove).toHaveBeenCalledWith(message);
  });
});

describe('GuestMessagesService Drilldown & Moderation', () => {
  const invitationRepo = { findOne: jest.fn() };
  const guestRepo = { find: jest.fn() };
  const guestMessageRepo = {
    create: jest.fn(),
    find: jest.fn(),
    findOne: jest.fn(),
    save: jest.fn(),
    createQueryBuilder: jest.fn(),
  };

  const service = new GuestMessagesService(
    guestMessageRepo as never,
    invitationRepo as never,
    guestRepo as never,
  );

  beforeEach(() => {
    jest.clearAllMocks();
  });

  describe('findPublicByInvitationId', () => {
    it('returns only published messages and strips private fields', async () => {
      invitationRepo.findOne.mockResolvedValue({ id: 10, isPublished: true });
      guestMessageRepo.find.mockResolvedValue([
        {
          id: 7,
          guestName: 'Olip',
          message: 'Selamat',
          rsvpStatus: 'hadir',
          totalGuests: 2,
          createdAt: new Date('2026-11-02T09:38:27Z'),
          status: 'published',
          guest: { id: 99, accessToken: 'secret-token', phone: '0812' },
          invitation: { id: 10, user: { email: 'owner@example.com' } },
        },
      ]);

      const res = await service.findPublicByInvitationId(10);

      expect(guestMessageRepo.find).toHaveBeenCalledWith({
        where: [
          { invitation: { id: 10 }, status: 'published' },
          { invitation: { id: 10 }, status: expect.anything() },
        ],
        order: { createdAt: 'DESC' },
        take: 200,
      });
      expect(res).toEqual([
        {
          id: 7,
          guestName: 'Olip',
          message: 'Selamat',
          rsvpStatus: 'hadir',
          totalGuests: 2,
          createdAt: new Date('2026-11-02T09:38:27Z'),
        },
      ]);
      expect(JSON.stringify(res)).not.toMatch(/secret-token|owner@example|0812/);
    });

    it('throws NotFoundException when invitation is not found', async () => {
      invitationRepo.findOne.mockResolvedValue(null);

      await expect(service.findPublicByInvitationId(999)).rejects.toThrow(
        new NotFoundException('Invitation not found'),
      );
    });

    it('throws ForbiddenException when invitation is not published', async () => {
      invitationRepo.findOne.mockResolvedValue({ id: 10, isPublished: false });

      await expect(service.findPublicByInvitationId(10)).rejects.toThrow(
        new ForbiddenException('Undangan belum aktif atau masih dalam status draft'),
      );
    });
  });

  describe('findByInvitationId', () => {
    it('queries published and null status messages', async () => {
      guestMessageRepo.find.mockResolvedValue([
        { id: 1, status: 'published' },
      ]);

      const res = await service.findByInvitationId(10);
      expect(guestMessageRepo.find).toHaveBeenCalledWith({
        where: [
          { invitation: { id: 10 }, status: 'published' },
          { invitation: { id: 10 }, status: expect.anything() },
        ],
        order: { createdAt: 'DESC' },
      });
      expect(res).toHaveLength(1);
    });
  });

  describe('getGuestDrilldown', () => {
    it('calculates guest drilldown metrics accurately', async () => {
      invitationRepo.findOne.mockResolvedValue({
        id: 10,
        user: { id: 50 },
      });

      const mockGuests = [
        { id: 1, statusSend: 'sent', firstVisitAt: new Date(), rsvpStatus: 'hadir', pax: 2 },
        { id: 2, statusSend: 'delivered', firstVisitAt: null, visitCount: 3, rsvpStatus: 'tidak', pax: 1 },
        { id: 3, statusSend: '', firstVisitAt: null, visitCount: 0, rsvpStatus: 'ragu', pax: 1 },
        { id: 4, statusSend: null, firstVisitAt: null, visitCount: 0, rsvpStatus: 'belum', pax: 1 },
      ];

      const mockMessages = [
        { id: 1, status: 'published', message: 'Selamat ya!' },
        { id: 2, status: 'hidden', message: 'Spam' },
        { id: 3, status: 'flagged_spam', message: 'Promo link' },
        { id: 4, status: null, message: 'Barakallah' },
      ];

      guestRepo.find.mockResolvedValue(mockGuests);
      guestMessageRepo.find.mockResolvedValue(mockMessages);

      const drilldown = await service.getGuestDrilldown(10, { id: 50, isAdmin: false });

      expect(drilldown.totalGuests).toBe(4);
      expect(drilldown.sentCount).toBe(2); // id 1, 2
      expect(drilldown.openedCount).toBe(2); // id 1 (firstVisitAt), id 2 (visitCount > 0)
      expect(drilldown.respondedCount).toBe(3); // hadir, tidak, ragu
      expect(drilldown.totalPax).toBe(2); // only hadir has pax = 2
      expect(drilldown.wishesSummary).toEqual({
        total: 4,
        published: 2, // 'published' and null
        hidden: 1,
        flaggedSpam: 1,
      });
      expect(drilldown.messages).toHaveLength(4);
    });
  });

  describe('moderateMessage', () => {
    it('allows owner or admin to moderate status', async () => {
      const msg = {
        id: 1,
        status: 'published',
        invitation: { user: { id: 50 } },
      };
      guestMessageRepo.findOne.mockResolvedValue(msg);
      guestMessageRepo.save.mockImplementation((val) => Promise.resolve(val));

      const updated = await service.moderateMessage(1, 'hidden', { id: 50, isAdmin: false });
      expect(updated.status).toBe('hidden');
    });

    it('rejects invalid status', async () => {
      await expect(
        service.moderateMessage(1, 'invalid_status', { id: 50, isAdmin: false }),
      ).rejects.toThrow();
    });
  });

  describe('adminGetMessages', () => {
    it('queries with search and pagination', async () => {
      const mockQb = {
        leftJoinAndSelect: jest.fn().mockReturnThis(),
        andWhere: jest.fn().mockReturnThis(),
        orderBy: jest.fn().mockReturnThis(),
        skip: jest.fn().mockReturnThis(),
        take: jest.fn().mockReturnThis(),
        getManyAndCount: jest.fn().mockResolvedValue([[{ id: 1 }], 1]),
      };
      guestMessageRepo.createQueryBuilder.mockReturnValue(mockQb);

      const res = await service.adminGetMessages({
        invitationId: 10,
        status: 'flagged_spam',
        search: 'bot',
        page: 1,
        limit: 10,
      });

      expect(mockQb.andWhere).toHaveBeenCalledWith('invitation.id = :invitationId', { invitationId: 10 });
      expect(mockQb.andWhere).toHaveBeenCalledWith('gm.status = :status', { status: 'flagged_spam' });
      expect(res.total).toBe(1);
    });
  });

  describe('songRequest & getSongRequestsByInvitationId (SAT-70)', () => {
    it('sanitizes and stores optional songRequest when creating a guest message', async () => {
      invitationRepo.findOne.mockResolvedValue({ id: 10, isPublished: true });
      guestMessageRepo.create.mockImplementation((dto) => dto);
      guestMessageRepo.save.mockImplementation(async (e) => ({ id: 99, ...e }));

      const res = await service.create({
        invitationId: 10,
        guestName: 'Raka',
        message: 'Happy wedding!',
        rsvpStatus: 'hadir',
        totalGuests: 2,
        songRequest: '  Perfect - Ed Sheeran  ',
      });

      expect(res.songRequest).toBe('Perfect - Ed Sheeran');
    });

    it('groups and sorts song requests by frequency for Band/DJ export', async () => {
      invitationRepo.findOne.mockResolvedValue({ id: 10, user: { id: 50 } });
      guestMessageRepo.find.mockResolvedValue([
        { id: 1, guestName: 'Andi', songRequest: 'Perfect - Ed Sheeran', createdAt: new Date('2026-11-01T10:00:00Z') },
        { id: 2, guestName: 'Budi', songRequest: 'perfect - ed sheeran', createdAt: new Date('2026-11-01T11:00:00Z') },
        { id: 3, guestName: 'Sinta', songRequest: 'Lagu Pernikahan Kita', createdAt: new Date('2026-11-01T12:00:00Z') },
        { id: 4, guestName: 'Dina', songRequest: null, createdAt: new Date('2026-11-01T13:00:00Z') },
      ]);

      const res = await service.getSongRequestsByInvitationId(10, {
        id: 50,
        isAdmin: false,
      });

      expect(res.totalRequests).toBe(3);
      expect(res.songs[0]).toEqual({
        songRequest: 'Perfect - Ed Sheeran',
        count: 2,
        guests: ['Andi', 'Budi'],
      });
      expect(res.songs[1]).toEqual({
        songRequest: 'Lagu Pernikahan Kita',
        count: 1,
        guests: ['Sinta'],
      });
    });
  });
});

