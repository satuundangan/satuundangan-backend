import { Test, TestingModule } from '@nestjs/testing';
import { InvitationService } from './invitation.service';
import { getRepositoryToken } from '@nestjs/typeorm';
import { Invitation, InvitationPackage, PACKAGE_FEATURES } from './invitation.entity';
import { Guest } from '../dashboard-user/guest/guest.entity';
import { GuestMessage } from '../guest-messages/guest-message.entity';
import { InvitationActivity, ActivityAction } from '../dashboard/invitation-activity.entity';
import { TemplateDesign } from '../template-design/template-design.entity';
import { User } from '../user/user.entity';
import { Payment } from '../payment/payment.entity';
import { ConfigService } from '@nestjs/config';
import { ForbiddenException, NotFoundException } from '@nestjs/common';

describe('InvitationService', () => {
  let service: InvitationService;
  let invitationRepo: any;
  let guestRepo: any;
  let guestMessageRepo: any;
  let activityRepo: any;
  let templateRepo: any;
  let userRepo: any;
  let paymentRepo: any;

  beforeEach(async () => {
    invitationRepo = {
      findOne: jest.fn(),
      create: jest.fn(),
      save: jest.fn(),
      remove: jest.fn(),
      increment: jest.fn().mockResolvedValue(true),
    };

    guestRepo = {
      findOne: jest.fn(),
      find: jest.fn(),
      count: jest.fn().mockResolvedValue(0),
      save: jest.fn().mockImplementation(async (g) => g),
    };

    guestMessageRepo = {
      findOne: jest.fn(),
      find: jest.fn().mockResolvedValue([]),
      count: jest.fn().mockResolvedValue(0),
    };

    activityRepo = {
      create: jest.fn().mockImplementation((a) => a),
      save: jest.fn().mockResolvedValue(true),
    };

    templateRepo = {
      findOne: jest.fn(),
    };

    userRepo = {
      findOne: jest.fn(),
    };

    paymentRepo = {
      count: jest.fn().mockResolvedValue(0),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        InvitationService,
        { provide: getRepositoryToken(Invitation), useValue: invitationRepo },
        { provide: getRepositoryToken(Guest), useValue: guestRepo },
        { provide: getRepositoryToken(GuestMessage), useValue: guestMessageRepo },
        { provide: getRepositoryToken(InvitationActivity), useValue: activityRepo },
        { provide: getRepositoryToken(TemplateDesign), useValue: templateRepo },
        { provide: getRepositoryToken(User), useValue: userRepo },
        { provide: getRepositoryToken(Payment), useValue: paymentRepo },
        { provide: ConfigService, useValue: { get: jest.fn() } },
      ],
    }).compile();

    service = module.get<InvitationService>(InvitationService);
  });

  afterEach(async () => {
    await service.onModuleDestroy();
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });

  describe('findBySlug (Public vs Private Access)', () => {
    it('should throw NotFoundException if invitation does not exist', async () => {
      invitationRepo.findOne.mockResolvedValue(null);

      await expect(service.findBySlug('non-existent')).rejects.toThrow(
        NotFoundException,
      );
    });

    it('should throw ForbiddenException if invitation is not published', async () => {
      invitationRepo.findOne.mockResolvedValue({
        id: 1,
        slug: 'unpublished-inv',
        isPublished: false,
        isGuestPublic: true,
      });

      await expect(service.findBySlug('unpublished-inv')).rejects.toThrow(
        new ForbiddenException('Undangan belum dipublikasikan'),
      );
    });

    it('should throw 403 Forbidden with Indonesian message if isGuestPublic is false', async () => {
      invitationRepo.findOne.mockResolvedValue({
        id: 2,
        slug: 'private-inv',
        isPublished: true,
        isGuestPublic: false,
      });

      await expect(service.findBySlug('private-inv')).rejects.toThrow(
        new ForbiddenException(
          'Undangan ini privat. Gunakan link undangan khusus dari pemilik.',
        ),
      );
    });

    it('should return invitation data when isGuestPublic is true and published', async () => {
      invitationRepo.findOne.mockResolvedValue({
        id: 3,
        slug: 'public-wedding',
        title: 'Public Wedding',
        isPublished: true,
        isGuestPublic: true,
        package: InvitationPackage.BASIC,
        templateDesign: { slug: 'dark-elegant', price: 0 },
      });

      const result = await service.findBySlug('public-wedding');
      await service.flushViewBuffer();

      expect(result).toBeDefined();
      expect(result.slug).toBe('public-wedding');
      expect(invitationRepo.increment).toHaveBeenCalledWith(
        { id: 3 },
        'views',
        1,
      );
      expect(activityRepo.create).toHaveBeenCalledWith(
        expect.objectContaining({
          action: ActivityAction.VIEW,
          guestName: null,
        }),
      );
    });
  });

  describe('findWithGuest (Guest Access Token vs Slug)', () => {
    it('should throw NotFoundException if invitation does not exist', async () => {
      invitationRepo.findOne.mockResolvedValue(null);

      await expect(service.findWithGuest('slug', 'token')).rejects.toThrow(
        NotFoundException,
      );
    });

    it('should throw ForbiddenException if invitation is not published', async () => {
      invitationRepo.findOne.mockResolvedValue({
        id: 10,
        slug: 'slug',
        isPublished: false,
        guests: [],
      });

      await expect(service.findWithGuest('slug', 'token')).rejects.toThrow(
        new ForbiddenException('Undangan belum dipublikasikan'),
      );
    });

    it('should grant access and return 200 when guestSlug matches accessToken on private invitation', async () => {
      const mockGuest = {
        id: 101,
        name: 'Raden Budi',
        slug: 'raden-budi',
        accessToken: 'secure-token-xyz-12345678',
        group: 'VIP',
        degree: 'S.T.',
        visitCount: 0,
        firstVisitAt: null,
      };

      invitationRepo.findOne.mockResolvedValue({
        id: 20,
        slug: 'private-inv',
        title: 'The Wedding of Romeo & Juliet',
        isPublished: true,
        isGuestPublic: false,
        package: InvitationPackage.PREMIUM,
      });
      guestRepo.findOne.mockResolvedValue(mockGuest);

      const result = await service.findWithGuest(
        'private-inv',
        'secure-token-xyz-12345678',
      );
      await service.flushViewBuffer();

      expect(result).toBeDefined();
      expect(result.invitation.slug).toBe('private-inv');
      expect(result.guest.name).toBe('Raden Budi');
      expect(result.guest.slug).toBe('raden-budi');
      expect(result.guest.accessToken).toBe('secure-token-xyz-12345678');
      expect(mockGuest.visitCount).toBe(1);
      expect(mockGuest.firstVisitAt).toBeInstanceOf(Date);
      expect(guestRepo.save).toHaveBeenCalledWith(mockGuest);
      expect(invitationRepo.increment).toHaveBeenCalledWith(
        { id: 20 },
        'views',
        1,
      );
      expect(activityRepo.create).toHaveBeenCalledWith(
        expect.objectContaining({
          action: ActivityAction.VIEW,
          guestName: 'Raden Budi',
        }),
      );
    });

    it('should throw NotFoundException when isGuestPublic is false and guestSlug is raw slug (not accessToken)', async () => {
      const mockGuest = {
        id: 102,
        name: 'Siti Sarah',
        slug: 'siti-sarah',
        accessToken: 'secret-token-abc-999',
      };

      invitationRepo.findOne.mockResolvedValue({
        id: 21,
        slug: 'private-inv',
        isPublished: true,
        isGuestPublic: false,
      });
      guestRepo.findOne.mockResolvedValue(null);

      // User tries to access with readable slug instead of secret accessToken
      await expect(
        service.findWithGuest('private-inv', 'siti-sarah'),
      ).rejects.toThrow(new NotFoundException('Guest not found'));
    });

    it('should grant access when isGuestPublic is true and guestSlug is raw slug', async () => {
      const mockGuest = {
        id: 103,
        name: 'Ahmad Dahlan',
        slug: 'ahmad-dahlan',
        accessToken: 'token-dahlan',
        visitCount: 2,
        firstVisitAt: new Date('2026-01-01'),
      };

      invitationRepo.findOne.mockResolvedValue({
        id: 22,
        slug: 'public-inv',
        isPublished: true,
        isGuestPublic: true,
      });
      guestRepo.findOne.mockResolvedValue(mockGuest);

      const result = await service.findWithGuest('public-inv', 'ahmad-dahlan');

      expect(result).toBeDefined();
      expect(result.guest.name).toBe('Ahmad Dahlan');
      expect(mockGuest.visitCount).toBe(3);
    });

    it('should lazily generate accessToken if guest has none on access', async () => {
      const mockGuest = {
        id: 104,
        name: 'Tamu Legacy',
        slug: 'tamu-legacy',
        accessToken: null,
        visitCount: 0,
        firstVisitAt: null,
      };

      invitationRepo.findOne.mockResolvedValue({
        id: 23,
        slug: 'public-inv',
        isPublished: true,
        isGuestPublic: true,
      });
      guestRepo.findOne.mockResolvedValue(mockGuest);

      const result = await service.findWithGuest('public-inv', 'tamu-legacy');

      expect(result).toBeDefined();
      expect(mockGuest.accessToken).toBeTruthy();
      expect(typeof mockGuest.accessToken).toBe('string');
      expect((mockGuest.accessToken as unknown as string).length).toBeGreaterThan(16);
      expect(guestRepo.save).toHaveBeenCalled();
    });
  });

  describe('create', () => {
    it('sets expiredAt to 366 days (365 + 1 hari / 1 tahun) in the future', async () => {
      const mockUser = { id: 1, email: 'test@example.com' } as User;
      const dto: any = {
        title: 'Budi & Ani',
        coupleName: 'Budi & Ani',
        slug: 'budi-ani',
        package: InvitationPackage.BASIC,
        mergeEvents: true,
      };

      invitationRepo.findOne.mockResolvedValue(null);
      invitationRepo.create.mockImplementation((data: any) => ({ ...data, id: 99 }));
      invitationRepo.save.mockImplementation(async (inv: any) => inv);

      const before = new Date();
      await service.create(dto, mockUser);

      expect(invitationRepo.create).toHaveBeenCalled();
      const createArgs = invitationRepo.create.mock.calls[0][0];
      expect(createArgs.expiredAt).toBeDefined();

      const diffDays = Math.round(
        (createArgs.expiredAt.getTime() - before.getTime()) / (1000 * 60 * 60 * 24),
      );
      expect(diffDays).toBe(366);
    });

    it('always enforces draft status (isPublished: false and publishedAt: null) even if dto specifies published', async () => {
      const mockUser = { id: 1, email: 'test@example.com' } as User;
      const dto: any = {
        title: 'Budi & Ani',
        coupleName: 'Budi & Ani',
        slug: 'budi-ani',
        package: InvitationPackage.BASIC,
        mergeEvents: true,
        isPublished: true,
        is_published: true,
        publishedAt: new Date(),
      };

      invitationRepo.findOne.mockResolvedValue(null);
      invitationRepo.create.mockImplementation((data: any) => ({ ...data, id: 99 }));
      invitationRepo.save.mockImplementation(async (inv: any) => inv);

      const created = await service.create(dto, mockUser);

      expect(invitationRepo.create).toHaveBeenCalledWith(
        expect.objectContaining({
          isPublished: false,
          publishedAt: null,
        }),
      );
      expect(created.isPublished).toBe(false);
      expect(created.publishedAt).toBeNull();
    });
  });

  describe('update (paywall enforcement on publishing)', () => {
    const mockUser = { id: 1, email: 'test@example.com' } as User;

    beforeEach(() => {
      userRepo.findOne.mockResolvedValue({
        id: 1,
        emailVerifiedAt: new Date(),
        provider: 'email',
      });
    });

    it('throws ForbiddenException when updating isPublished: true without settlement payment', async () => {
      invitationRepo.findOne.mockResolvedValue({
        id: 10,
        isPublished: false,
        user: { id: 1 },
        package: InvitationPackage.BASIC,
      });
      paymentRepo.count.mockResolvedValue(0);

      await expect(
        service.update(10, { isPublished: true }, mockUser),
      ).rejects.toThrow(
        new ForbiddenException(
          'Selesaikan pembayaran untuk mempublikasikan undangan.',
        ),
      );
      expect(invitationRepo.save).not.toHaveBeenCalled();
    });

    it('allows publishing when invitation has successful payment settlement', async () => {
      const existingInv = {
        id: 10,
        isPublished: false,
        publishedAt: null,
        user: { id: 1 },
        package: InvitationPackage.PREMIUM,
        mergeEvents: true,
      };
      invitationRepo.findOne.mockResolvedValue({ ...existingInv });
      paymentRepo.count.mockResolvedValue(1);
      invitationRepo.save.mockImplementation(async (inv: any) => inv);

      const result = await service.update(10, { isPublished: true }, mockUser);

      expect(result.isPublished).toBe(true);
      expect(result.publishedAt).toBeInstanceOf(Date);
      expect(invitationRepo.save).toHaveBeenCalled();
    });

    it('allows publishing when user is unverified but invitation has successful payment settlement', async () => {
      userRepo.findOne.mockResolvedValue({
        id: 1,
        emailVerifiedAt: null,
        provider: 'email',
      });
      const existingInv = {
        id: 10,
        isPublished: false,
        publishedAt: null,
        user: { id: 1 },
        package: InvitationPackage.PREMIUM,
        mergeEvents: true,
      };
      invitationRepo.findOne.mockResolvedValue({ ...existingInv });
      paymentRepo.count.mockResolvedValue(1);
      invitationRepo.save.mockImplementation(async (inv: any) => inv);

      const result = await service.update(10, { isPublished: true }, mockUser);

      expect(result.isPublished).toBe(true);
      expect(result.publishedAt).toBeInstanceOf(Date);
      expect(invitationRepo.save).toHaveBeenCalled();
    });

    it('throws ForbiddenException for unverified email when updating isPublished: true without payment', async () => {
      userRepo.findOne.mockResolvedValue({
        id: 1,
        emailVerifiedAt: null,
        provider: 'email',
      });
      invitationRepo.findOne.mockResolvedValue({
        id: 10,
        isPublished: false,
        user: { id: 1 },
        package: InvitationPackage.BASIC,
      });
      paymentRepo.count.mockResolvedValue(0);

      await expect(
        service.update(10, { isPublished: true }, mockUser),
      ).rejects.toThrow(
        new ForbiddenException(
          'Verifikasi email diperlukan sebelum publish undangan.',
        ),
      );
      expect(invitationRepo.save).not.toHaveBeenCalled();
    });
  });

  describe('Custom subdomain tier gating', () => {
    const assertAllowed = (pkg?: InvitationPackage) =>
      (service as any).assertSubdomainAllowed(pkg);

    it('allows PREMIUM and EKSKLUSIF (matches PACKAGE_FEATURES.subdomain)', () => {
      expect(() => assertAllowed(InvitationPackage.PREMIUM)).not.toThrow();
      expect(() => assertAllowed(InvitationPackage.EKSKLUSIF)).not.toThrow();
    });

    it('rejects BASIC and a missing package with ForbiddenException', () => {
      expect(() => assertAllowed(InvitationPackage.BASIC)).toThrow(ForbiddenException);
      expect(() => assertAllowed(undefined)).toThrow(ForbiddenException);
    });
  });

  describe('PACKAGE_FEATURES & Branding (Watermark)', () => {
    it('enforces watermark: true on BASIC and watermark: false on PREMIUM & EKSKLUSIF', () => {
      expect(PACKAGE_FEATURES[InvitationPackage.BASIC].watermark).toBe(true);
      expect(PACKAGE_FEATURES[InvitationPackage.PREMIUM].watermark).toBe(false);
      expect(PACKAGE_FEATURES[InvitationPackage.EKSKLUSIF].watermark).toBe(false);
    });

    it('returns show_branding: true for BASIC and false for PREMIUM in findBySlug response', async () => {
      invitationRepo.findOne.mockResolvedValueOnce({
        id: 1,
        slug: 'basic-inv',
        isPublished: true,
        isGuestPublic: true,
        package: InvitationPackage.BASIC,
      });

      const basicRes = await service.findBySlug('basic-inv');
      expect(basicRes.show_branding).toBe(true);
      expect(basicRes.is_published).toBe(true);

      invitationRepo.findOne.mockResolvedValueOnce({
        id: 2,
        slug: 'premium-inv',
        isPublished: true,
        isGuestPublic: true,
        package: InvitationPackage.PREMIUM,
      });

      const premiumRes = await service.findBySlug('premium-inv');
      expect(premiumRes.show_branding).toBe(false);
      expect(premiumRes.is_published).toBe(true);
    });
  });

  describe('findAllByUser', () => {
    it('returns invitations mapped with payments, status, and expiry calculation', async () => {
      const mockInvitations = [
        {
          id: 10,
          title: 'Wedding A',
          slug: 'wedding-a',
          isPublished: true,
          package: InvitationPackage.PREMIUM,
          createdAt: new Date('2026-10-01T00:00:00Z'),
          updatedAt: new Date('2026-10-01T00:00:00Z'),
          templateDesign: { name: 'Rustic Floral' },
          payments: [
            {
              orderId: 'INV-10-SETTLED',
              status: 'settlement',
              amount: 79000,
              package: InvitationPackage.PREMIUM,
              paymentMethod: 'qris',
              settlementTime: new Date('2026-10-01T01:00:00Z'),
              createdAt: new Date('2026-10-01T00:30:00Z'),
            },
          ],
        },
        {
          id: 11,
          title: 'Wedding B',
          slug: 'wedding-b',
          isPublished: false,
          package: InvitationPackage.BASIC,
          createdAt: new Date('2026-10-02T00:00:00Z'),
          templateDesign: null,
          payments: [
            {
              orderId: 'INV-11-PENDING',
              status: 'pending',
              amount: 49000,
              package: InvitationPackage.BASIC,
              paymentMethod: 'bank_transfer',
              settlementTime: null,
              createdAt: new Date('2026-10-02T00:30:00Z'),
            },
          ],
        },
      ];

      invitationRepo.findAndCount = jest.fn().mockResolvedValue([mockInvitations, 2]);

      const result = await service.findAllByUser(1, { page: 1, limit: 10 });

      expect(result.total).toBe(2);
      expect(result.data.length).toBe(2);

      // Check published invitation
      const first = result.data[0];
      expect(first.isPublished).toBe(true);
      expect(first.paymentStatus).toBe('settled');
      expect(first.latestOrderId).toBe('INV-10-SETTLED');
      expect(first.latestPayment?.amount).toBe(79000);
      expect(first.package).toBe(InvitationPackage.PREMIUM);
      expect(first.expiresAt).toBeDefined();

      // Check pending draft
      const second = result.data[1];
      expect(second.isPublished).toBe(false);
      expect(second.paymentStatus).toBe('pending');
      expect(second.latestOrderId).toBe('INV-11-PENDING');
      expect(second.package).toBe(InvitationPackage.BASIC);
      expect(second.expiresAt).toBeNull();
    });
  });

  describe('Zero-Risk Existing Paid Customer Protection (our-wedding)', () => {
    it('ensures our-wedding findBySlug returns show_branding: false and is_published: true', async () => {
      invitationRepo.findOne.mockResolvedValueOnce({
        id: 34,
        title: 'JanuaryWedding',
        slug: 'our-wedding',
        package: InvitationPackage.PREMIUM,
        isPublished: true,
        isGuestPublic: true,
        groomName: 'Nelson Pereira',
        brideName: 'Fransiska Tumbelaka',
        templateDesign: { slug: 'light-modern', price: 49000 },
        akadLocation: {
          dateTime: '2027-01-02T04:00:00.000Z',
          description: 'Gereja Katolik Santo Ambrosius',
        },
        resepsiLocation: {
          dateTime: '2027-01-02T06:00:00.000Z',
          description: 'Hotel Sol Marina Serpong',
        },
      });

      const res = await service.findBySlug('our-wedding');
      expect(res.id).toBe(34);
      expect(res.slug).toBe('our-wedding');
      expect(res.is_published).toBe(true);
      expect(res.show_branding).toBe(false);
      expect(res.package).toBe(InvitationPackage.PREMIUM);
      expect(res.content.groomName).toBe('Nelson Pereira');
      expect(res.content.brideName).toBe('Fransiska Tumbelaka');
    });

    it('allows owner of our-wedding to update content without being blocked by email or paywall checks', async () => {
      const existingOurWedding = {
        id: 34,
        title: 'JanuaryWedding',
        slug: 'our-wedding',
        package: InvitationPackage.PREMIUM,
        isPublished: true,
        mergeEvents: false,
        akadLocation: {
          dateTime: '2027-01-02T04:00:00.000Z',
          description: 'Gereja Katolik Santo Ambrosius',
        },
        resepsiLocation: {
          dateTime: '2027-01-02T06:00:00.000Z',
          description: 'Hotel Sol Marina Serpong',
        },
        user: { id: 100 },
      };
      invitationRepo.findOne.mockResolvedValue(existingOurWedding);
      paymentRepo.count.mockResolvedValue(1); // Settled payment exists
      invitationRepo.save.mockImplementation(async (inv: any) => inv);

      const updateResult = await service.update(
        34,
        {
          title: 'JanuaryWedding Updated',
          groomName: 'Nelson Pereira',
          brideName: 'Fransiska Tumbelaka',
        },
        { id: 100, email: 'nelson@example.com' } as User,
      );

      expect(updateResult.title).toBe('JanuaryWedding Updated');
      expect(invitationRepo.save).toHaveBeenCalled();
    });
  });

  describe('getLiveScreenFeed', () => {
    it('should throw NotFoundException if slug does not exist', async () => {
      invitationRepo.findOne.mockResolvedValue(null);

      await expect(
        service.getLiveScreenFeed('non-existent-slug'),
      ).rejects.toThrow(NotFoundException);

      expect(invitationRepo.findOne).toHaveBeenCalledWith({
        where: { slug: 'non-existent-slug' },
        relations: ['templateDesign'],
      });
    });

    it('should reject if unpublished without preview flag', async () => {
      invitationRepo.findOne.mockResolvedValue({
        id: 10,
        slug: 'unpublished-invitation',
        isPublished: false,
      });

      await expect(
        service.getLiveScreenFeed('unpublished-invitation'),
      ).rejects.toThrow(
        new ForbiddenException(
          'Layar Sapa hanya aktif untuk undangan yang telah dipublikasikan',
        ),
      );

      await expect(
        service.getLiveScreenFeed('unpublished-invitation', { preview: false }),
      ).rejects.toThrow(
        new ForbiddenException(
          'Layar Sapa hanya aktif untuk undangan yang telah dipublikasikan',
        ),
      );
    });

    it('should allow if unpublished with preview=true flag', async () => {
      const mockInvitation = {
        id: 20,
        slug: 'preview-invitation',
        title: 'Preview Wedding',
        isPublished: false,
        package: InvitationPackage.BASIC,
        templateDesign: { slug: 'minimalist', price: 0 },
      };

      invitationRepo.findOne.mockResolvedValue(mockInvitation);
      guestRepo.find.mockResolvedValue([]);
      guestMessageRepo.find.mockResolvedValue([]);
      guestRepo.count.mockResolvedValue(0);
      guestMessageRepo.count.mockResolvedValue(0);

      const result = await service.getLiveScreenFeed('preview-invitation', {
        preview: true,
      });

      expect(result).toBeDefined();
      expect(result.invitation.slug).toBe('preview-invitation');
      expect(result.recentCheckIns).toEqual([]);
      expect(result.recentWishes).toEqual([]);
      expect(result.stats).toEqual({
        totalGuests: 0,
        totalCheckedIn: 0,
        totalWishes: 0,
      });
      expect(result.serverTime).toBeDefined();
    });

    it('should successfully return live feed (invitation, recentCheckIns, recentWishes, stats)', async () => {
      const mockInvitation = {
        id: 30,
        slug: 'published-invitation',
        title: 'Budi & Ani Wedding',
        isPublished: true,
        package: InvitationPackage.PREMIUM,
        coupleName: 'Budi & Ani',
        groomName: 'Budi',
        brideName: 'Ani',
        templateDesign: { slug: 'floral-classic', price: 49000 },
      };

      const mockRecentCheckIns = [
        {
          id: 1,
          name: 'Hendra Kusuma',
          pax: 2,
          checkedInAt: new Date('2026-11-14T09:30:00Z'),
        },
        {
          id: 2,
          name: 'Siti Aminah',
          pax: 1,
          checkedInAt: new Date('2026-11-14T09:20:00Z'),
        },
      ];

      const mockRecentWishes = [
        {
          id: 101,
          guestName: 'Hendra Kusuma',
          message: 'Selamat menempuh hidup baru!',
          status: 'published',
          createdAt: new Date('2026-11-14T09:35:00Z'),
        },
      ];

      invitationRepo.findOne.mockResolvedValue(mockInvitation);
      guestRepo.find.mockResolvedValue(mockRecentCheckIns);
      guestMessageRepo.find.mockResolvedValue(mockRecentWishes);
      guestRepo.count
        .mockResolvedValueOnce(200) // totalGuests
        .mockResolvedValueOnce(85); // totalCheckedIn
      guestMessageRepo.count.mockResolvedValueOnce(60); // totalWishes

      const result = await service.getLiveScreenFeed('published-invitation');

      expect(result).toBeDefined();
      expect(result.invitation.slug).toBe('published-invitation');
      expect(result.invitation.content.coupleName).toBe('Budi & Ani');
      expect(result.recentCheckIns).toEqual(mockRecentCheckIns);
      expect(result.recentWishes).toEqual(mockRecentWishes);
      expect(result.stats).toEqual({
        totalGuests: 200,
        totalCheckedIn: 85,
        totalWishes: 60,
      });
      expect(result.serverTime).toBeDefined();
      expect(typeof result.serverTime).toBe('string');
      expect(new Date(result.serverTime!).getTime()).not.toBeNaN();
      expect(result.etag).toBeDefined();
    });

    it('should return notModified: true and skip heavy queries when ifNoneMatch matches computed etag (SAT-73)', async () => {
      const updatedAt = new Date('2026-11-14T08:00:00Z');
      const checkedInAt = new Date('2026-11-14T09:30:00Z');
      const wishCreatedAt = new Date('2026-11-14T09:35:00Z');

      const mockInvitation = {
        id: 30,
        slug: 'published-invitation',
        title: 'Budi & Ani Wedding',
        isPublished: true,
        package: InvitationPackage.PREMIUM,
        updatedAt,
        templateDesign: { slug: 'floral-classic', price: 49000 },
      };

      invitationRepo.findOne.mockResolvedValue(mockInvitation);
      guestRepo.findOne.mockResolvedValue({ checkedInAt });
      guestMessageRepo.findOne.mockResolvedValue({ createdAt: wishCreatedAt });

      const expectedEtag = `W/"30-${updatedAt.getTime()}-${checkedInAt.getTime()}-${wishCreatedAt.getTime()}"`;

      const result = await service.getLiveScreenFeed('published-invitation', {
        ifNoneMatch: expectedEtag,
      });

      expect(result).toEqual({
        notModified: true,
        etag: expectedEtag,
      });

      // Heavy queries must NOT be called
      expect(guestRepo.find).not.toHaveBeenCalled();
      expect(guestMessageRepo.find).not.toHaveBeenCalled();
      expect(guestRepo.count).not.toHaveBeenCalled();
      expect(guestMessageRepo.count).not.toHaveBeenCalled();

      // Ensure select includes id to prevent TypeORM ER_BAD_FIELD_ERROR
      expect(guestRepo.findOne).toHaveBeenCalledWith(
        expect.objectContaining({
          select: ['id', 'checkedInAt'],
        }),
      );
      expect(guestMessageRepo.findOne).toHaveBeenCalledWith(
        expect.objectContaining({
          select: ['id', 'createdAt'],
        }),
      );
    });

    it('should return full data with computed etag when ifNoneMatch does not match (SAT-73)', async () => {
      const updatedAt = new Date('2026-11-14T08:00:00Z');
      const checkedInAt = new Date('2026-11-14T09:30:00Z');
      const wishCreatedAt = new Date('2026-11-14T09:35:00Z');

      const mockInvitation = {
        id: 30,
        slug: 'published-invitation',
        title: 'Budi & Ani Wedding',
        isPublished: true,
        package: InvitationPackage.PREMIUM,
        coupleName: 'Budi & Ani',
        updatedAt,
        templateDesign: { slug: 'floral-classic', price: 49000 },
      };

      invitationRepo.findOne.mockResolvedValue(mockInvitation);
      guestRepo.findOne.mockResolvedValue({ checkedInAt });
      guestMessageRepo.findOne.mockResolvedValue({ createdAt: wishCreatedAt });
      guestRepo.find.mockResolvedValue([]);
      guestMessageRepo.find.mockResolvedValue([]);
      guestRepo.count.mockResolvedValue(10);
      guestMessageRepo.count.mockResolvedValue(5);

      const expectedEtag = `W/"30-${updatedAt.getTime()}-${checkedInAt.getTime()}-${wishCreatedAt.getTime()}"`;

      const result = await service.getLiveScreenFeed('published-invitation', {
        ifNoneMatch: 'W/"stale-etag-value"',
      });

      expect(result.notModified).toBeUndefined();
      expect(result.etag).toBe(expectedEtag);
      expect(result.invitation).toBeDefined();
      expect(result.recentCheckIns).toEqual([]);
      expect(result.recentWishes).toEqual([]);
      expect(guestRepo.find).toHaveBeenCalled();
      expect(guestMessageRepo.find).toHaveBeenCalled();
    });
  });

  describe('In-Memory View Count Buffer & Decoupled Row Lock (SAT-75)', () => {
    it('buffers multiple views and flushes them in a single aggregated increment call', async () => {
      // Simulate 5 views on invitation 101
      for (let i = 0; i < 5; i++) {
        service.recordBufferedView(101);
      }

      // Assert in-memory buffer count
      expect(service.getBufferedViews(101)).toBe(5);

      // Verify DB was NOT touched synchronously (eliminating row-lock contention)
      expect(invitationRepo.increment).not.toHaveBeenCalled();

      // Flush buffer
      await service.flushViewBuffer();

      // Verify single increment call with aggregated count = 5
      expect(invitationRepo.increment).toHaveBeenCalledTimes(1);
      expect(invitationRepo.increment).toHaveBeenCalledWith(
        { id: 101 },
        'views',
        5,
      );

      // Buffer should be empty after flush
      expect(service.getBufferedViews(101)).toBe(0);
    });

    it('buffers views across multiple invitations and flushes each in a single batched call', async () => {
      service.recordBufferedView(1);
      service.recordBufferedView(1);
      service.recordBufferedView(2);
      service.recordBufferedView(2);
      service.recordBufferedView(2);
      service.recordBufferedView(3);

      expect(service.getBufferedViews(1)).toBe(2);
      expect(service.getBufferedViews(2)).toBe(3);
      expect(service.getBufferedViews(3)).toBe(1);
      expect(invitationRepo.increment).not.toHaveBeenCalled();

      await service.flushViewBuffer();

      expect(invitationRepo.increment).toHaveBeenCalledTimes(3);
      expect(invitationRepo.increment).toHaveBeenCalledWith({ id: 1 }, 'views', 2);
      expect(invitationRepo.increment).toHaveBeenCalledWith({ id: 2 }, 'views', 3);
      expect(invitationRepo.increment).toHaveBeenCalledWith({ id: 3 }, 'views', 1);

      expect(service.getBufferedViews(1)).toBe(0);
      expect(service.getBufferedViews(2)).toBe(0);
      expect(service.getBufferedViews(3)).toBe(0);
    });

    it('does nothing when flushViewBuffer is called on an empty buffer', async () => {
      await service.flushViewBuffer();
      expect(invitationRepo.increment).not.toHaveBeenCalled();
    });

    it('restores counts back into the buffer if repository increment throws an error', async () => {
      invitationRepo.increment.mockRejectedValueOnce(
        new Error('MySQL Deadlock / Lock wait timeout'),
      );

      service.recordBufferedView(202);
      service.recordBufferedView(202);
      service.recordBufferedView(202);

      expect(service.getBufferedViews(202)).toBe(3);

      // Flush should catch the error and restore count back to buffer
      await service.flushViewBuffer();

      expect(invitationRepo.increment).toHaveBeenCalledTimes(1);
      expect(service.getBufferedViews(202)).toBe(3);

      // Subsequent views arrive
      service.recordBufferedView(202);
      expect(service.getBufferedViews(202)).toBe(4);

      // Next flush succeeds
      invitationRepo.increment.mockResolvedValueOnce(true);
      await service.flushViewBuffer();

      expect(invitationRepo.increment).toHaveBeenCalledTimes(2);
      expect(invitationRepo.increment).toHaveBeenLastCalledWith(
        { id: 202 },
        'views',
        4,
      );
      expect(service.getBufferedViews(202)).toBe(0);
    });

    it('manages timer lifecycle with onModuleInit and onModuleDestroy', async () => {
      service.onModuleInit();

      service.recordBufferedView(303);
      service.recordBufferedView(303);
      expect(service.getBufferedViews(303)).toBe(2);

      // onModuleDestroy should clear timer and flush pending buffer
      await service.onModuleDestroy();

      expect(invitationRepo.increment).toHaveBeenCalledWith(
        { id: 303 },
        'views',
        2,
      );
      expect(service.getBufferedViews(303)).toBe(0);
    });
  });

  describe('In-Memory Caching & Invalidation (SAT-80)', () => {
    it('caches findBySlug response and serves repeat calls without querying DB', async () => {
      invitationRepo.findOne.mockResolvedValue({
        id: 404,
        slug: 'cached-wedding',
        title: 'Cached Wedding',
        isPublished: true,
        isGuestPublic: true,
        package: InvitationPackage.BASIC,
        templateDesign: { slug: 'dark-elegant', price: 0 },
      });

      // First call: queries DB
      const res1 = await service.findBySlug('cached-wedding');
      expect(res1.slug).toBe('cached-wedding');
      expect(invitationRepo.findOne).toHaveBeenCalledTimes(1);

      // Second call: served from in-memory cache
      const res2 = await service.findBySlug('cached-wedding');
      expect(res2.slug).toBe('cached-wedding');
      expect(invitationRepo.findOne).toHaveBeenCalledTimes(1); // not called again!

      // Views still incremented for analytics
      expect(activityRepo.create).toHaveBeenCalledTimes(2);
    });

    it('invalidates cache when invitation is updated', async () => {
      const mockInv = {
        id: 505,
        slug: 'to-update-wedding',
        title: 'Original Title',
        isPublished: true,
        isGuestPublic: true,
        package: InvitationPackage.BASIC,
        user: { id: 1 },
        templateDesign: { slug: 'dark-elegant', price: 0 },
        akadLocation: { dateTime: '2026-12-01T10:00:00.000Z' },
        resepsiLocation: { dateTime: '2026-12-01T13:00:00.000Z' },
      };

      invitationRepo.findOne.mockResolvedValue(mockInv);
      invitationRepo.save.mockResolvedValue({
        ...mockInv,
        title: 'Updated Title',
      });

      // Prime cache
      await service.findBySlug('to-update-wedding');
      expect(invitationRepo.findOne).toHaveBeenCalledTimes(1);

      // Perform update
      await service.update(
        505,
        { title: 'Updated Title' } as any,
        { id: 1 } as any,
      );

      // Next findBySlug should hit DB again
      await service.findBySlug('to-update-wedding');
      expect(invitationRepo.findOne).toHaveBeenCalledTimes(3); // 1 initial + 1 in update findOneById + 1 re-query
    });

    it('invalidates cache when invitation is removed', async () => {
      const mockInv = {
        id: 606,
        slug: 'to-remove-wedding',
        title: 'Remove Title',
        isPublished: true,
        isGuestPublic: true,
        package: InvitationPackage.BASIC,
        user: { id: 1 },
        templateDesign: { slug: 'dark-elegant', price: 0 },
      };

      invitationRepo.findOne.mockResolvedValue(mockInv);
      invitationRepo.remove.mockResolvedValue(mockInv);

      // Prime cache
      await service.findBySlug('to-remove-wedding');
      expect(invitationRepo.findOne).toHaveBeenCalledTimes(1);

      // Remove
      await service.remove(606, { id: 1 } as any);

      // Next findBySlug should hit DB again (and throw NotFound if DB returns null)
      invitationRepo.findOne.mockResolvedValue(null);
      await expect(service.findBySlug('to-remove-wedding')).rejects.toThrow(
        NotFoundException,
      );
    });
  });
});
