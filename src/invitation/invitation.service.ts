import {
  ForbiddenException,
  Injectable,
  NotFoundException,
  BadRequestException,
  Logger,
  OnModuleInit,
  OnModuleDestroy,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import {
  Invitation,
  InvitationPackage,
  PACKAGE_FEATURES,
  PackageFeatures,
} from './invitation.entity';
import { CreateInvitationDto } from './dto/create-invitation.dto';
import { UpdateInvitationDto } from './dto/update-invitation.dto';
import { User } from '../user/user.entity';
import slugify from 'slugify';
import { randomBytes } from 'crypto';
import { Guest } from '../dashboard-user/guest/guest.entity';
import { PaginationQueryDto } from '../admin/dto/pagination-query.dto';
import {
  ActivityAction,
  InvitationActivity,
} from '../dashboard/invitation-activity.entity';
import { TemplateDesign } from '../template-design/template-design.entity';
import { Payment } from '../payment/payment.entity';
import { PaymentStatus } from '../payment/types/payment.type';
import { ConfigService } from '@nestjs/config';
import {
  normalizeSubdomain,
  validateSubdomainFormat,
  type SubdomainCheckResult,
} from './subdomain.util';
import { Not, IsNull } from 'typeorm';
import { GuestMessage } from '../guest-messages/guest-message.entity';

interface CachedPublicInvitation {
  response: any;
  invitation: Invitation;
  expiresAt: number;
}

@Injectable()
export class InvitationService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(InvitationService.name);
  private viewCountBuffer: Map<number, number> = new Map();
  private flushTimer: NodeJS.Timeout | null = null;
  private readonly publicInvitationCache: Map<string, CachedPublicInvitation> =
    new Map();
  private readonly CACHE_TTL_MS = 30000; // 30 seconds in-memory TTL

  constructor(
    @InjectRepository(Invitation)
    private readonly invitationRepo: Repository<Invitation>,
    @InjectRepository(Guest)
    private readonly guestRepo: Repository<Guest>,
    @InjectRepository(GuestMessage)
    private readonly guestMessageRepo: Repository<GuestMessage>,
    @InjectRepository(InvitationActivity)
    private readonly activityRepo: Repository<InvitationActivity>,
    @InjectRepository(TemplateDesign)
    private readonly templateRepo: Repository<TemplateDesign>,
    @InjectRepository(User)
    private readonly userRepo: Repository<User>,
    @InjectRepository(Payment)
    private readonly paymentRepo: Repository<Payment>,
    private readonly configService: ConfigService,
  ) {}

  onModuleInit(): void {
    if (this.flushTimer) {
      clearInterval(this.flushTimer);
    }
    this.flushTimer = setInterval(() => {
      void this.flushViewBuffer();
    }, 10000);
    this.flushTimer.unref?.();
  }

  async onModuleDestroy(): Promise<void> {
    if (this.flushTimer) {
      clearInterval(this.flushTimer);
      this.flushTimer = null;
    }
    await this.flushViewBuffer();
  }

  recordBufferedView(invitationId: number): void {
    const current = this.viewCountBuffer.get(invitationId) || 0;
    this.viewCountBuffer.set(invitationId, current + 1);
  }

  getBufferedViews(invitationId: number): number {
    return this.viewCountBuffer.get(invitationId) || 0;
  }

  async flushViewBuffer(): Promise<void> {
    if (this.viewCountBuffer.size === 0) {
      return;
    }

    const snapshot = new Map(this.viewCountBuffer);
    this.viewCountBuffer.clear();

    for (const [invitationId, count] of snapshot.entries()) {
      try {
        await this.invitationRepo.increment({ id: invitationId }, 'views', count);
      } catch (err) {
        this.logger.error(
          `Failed to flush view count buffer for invitationId=${invitationId} count=${count}`,
          err instanceof Error ? err.stack : String(err),
        );
        const existing = this.viewCountBuffer.get(invitationId) || 0;
        this.viewCountBuffer.set(invitationId, existing + count);
      }
    }
  }

  getFromPublicCache(key: string): CachedPublicInvitation | null {
    const cached = this.publicInvitationCache.get(key);
    if (!cached) return null;
    if (Date.now() > cached.expiresAt) {
      this.publicInvitationCache.delete(key);
      return null;
    }
    return cached;
  }

  setInPublicCache(key: string, invitation: Invitation, response: any): void {
    if (this.publicInvitationCache.size > 2000) {
      const oldestKey = this.publicInvitationCache.keys().next().value;
      if (oldestKey) this.publicInvitationCache.delete(oldestKey);
    }
    this.publicInvitationCache.set(key, {
      response,
      invitation,
      expiresAt: Date.now() + this.CACHE_TTL_MS,
    });
  }

  invalidatePublicCache(slug?: string | null, subdomain?: string | null): void {
    if (slug) {
      this.publicInvitationCache.delete(`slug:${slug}`);
    }
    if (subdomain) {
      this.publicInvitationCache.delete(`subdomain:${subdomain}`);
    }
  }

  clearPublicCache(): void {
    this.publicInvitationCache.clear();
  }

  async create(dto: CreateInvitationDto, user: User): Promise<Invitation> {
    this.logger.log(
      `Creating invitation userId=${user.id} templateDesignId=${dto.templateDesignId ?? 'none'} mergeEvents=${dto.mergeEvents}`,
    );

    // 1. Template Validation
    if (dto.templateDesignId) {
      const template = await this.templateRepo.findOne({
        where: { id: dto.templateDesignId },
      });
      if (!template)
        throw new NotFoundException(
          `Template design with ID ${dto.templateDesignId} not found`,
        );
    }

    // Custom music is gated by the chosen package tier, not the template.
    if (dto.isCustomMusic) {
      if (!dto.templateDesignId) {
        throw new BadRequestException(
          'Template Design ID is required for custom music',
        );
      }
      if (!this.featuresFor(dto.package).customMusic) {
        throw new ForbiddenException(
          'Musik custom hanya tersedia untuk paket Premium & Eksklusif.',
        );
      }
    }

    const invitationData = {
      ...dto,
      isPublished: false,
      publishedAt: null,
      akadLocation: dto.akadLocation || {
        mapUrl: '',
        description: '',
        dateTime: '',
      },
      resepsiLocation: dto.resepsiLocation || {
        mapUrl: '',
        description: '',
        dateTime: '',
      },
      menu: dto.menu || { title: 'Menu Makanan', items: [] },
      socialMedia: dto.socialMedia || {},
      socialMediaBrides: dto.socialMediaBrides || {},
      socialMediaGroom: dto.socialMediaGroom || {},
      parents: dto.parents || { brideParents: '', groomParents: '' },
      galleryImages: this.applyGalleryPolicy(dto.package, dto.galleryImages),
      bankAccounts: dto.bankAccounts || [],
    };

    // Ensure Unified Logic for Events
    if (invitationData.mergeEvents) {
      // Prioritize akadLocation if available, otherwise use resepsiLocation
      if (dto.akadLocation) {
        invitationData.resepsiLocation = invitationData.akadLocation;
      } else if (dto.resepsiLocation) {
        invitationData.akadLocation = invitationData.resepsiLocation;
      }
    }
    this.validateEventSchedule(
      invitationData.akadLocation,
      invitationData.resepsiLocation,
      invitationData.mergeEvents,
    );

    const expiredAt = new Date();
    expiredAt.setDate(expiredAt.getDate() + 366); // 365 + 1 hari (1 tahun penuh)

    const invitation = this.invitationRepo.create({
      ...invitationData,
      isPublished: false,
      publishedAt: null,
      user,
      expiredAt,
    });
    invitation.isPublished = false;
    invitation.publishedAt = null;

    // Slug generation logic (Auto-resolve duplicates)
    let baseSlug = dto.slug;

    if (!baseSlug) {
      baseSlug = slugify(dto.coupleName || dto.title || 'undangan', {
        lower: true,
        strict: true,
      });
    }

    let slug = baseSlug;
    let count = 1;

    // Check availability and append counter if necessary
    while (await this.invitationRepo.findOne({ where: { slug } })) {
      slug = `${baseSlug}-${count++}`;
    }

    invitation.slug = slug;

    // Custom subdomain (optional). Tier-gated + validated + unique, else reject.
    if (dto.subdomain) {
      this.assertSubdomainAllowed(dto.package);
      invitation.subdomain = await this.resolveSubdomain(dto.subdomain);
    } else {
      invitation.subdomain = null;
    }

    const saved = await this.invitationRepo.save(invitation);
    this.logger.log(
      `Invitation created invitationId=${saved.id} slug=${saved.slug} subdomain=${saved.subdomain ?? '-'} userId=${user.id}`,
    );
    return saved;
  }

  async findAllByUser(userId: number, query: PaginationQueryDto) {
    const { page = 1, limit = 10 } = query;
    const skip = (page - 1) * limit;

    const [raw_data, total] = await this.invitationRepo.findAndCount({
      where: { user: { id: userId } },
      order: { createdAt: 'DESC' },
      skip,
      take: limit,
      relations: ['templateDesign', 'payments'],
    });

    const invitationIds = raw_data.map((inv) => inv.id).filter(Boolean);
    const guestStatsMap: Record<number, { total: number; confirmed: number }> = {};
    const wishStatsMap: Record<number, number> = {};

    if (invitationIds.length > 0 && typeof this.guestRepo?.createQueryBuilder === 'function') {
      try {
        const guestStats = await this.guestRepo
          .createQueryBuilder('g')
          .select('g.invitation_id', 'invitationId')
          .addSelect('COUNT(*)', 'total')
          .addSelect(
            "SUM(CASE WHEN LOWER(g.rsvp_status) IN ('hadir', 'attending', 'yes') THEN 1 ELSE 0 END)",
            'confirmed',
          )
          .where('g.invitation_id IN (:...invitationIds)', { invitationIds })
          .groupBy('g.invitation_id')
          .getRawMany();

        if (Array.isArray(guestStats)) {
          guestStats.forEach((st) => {
            const invId = Number(st.invitationId);
            guestStatsMap[invId] = {
              total: Number(st.total || 0),
              confirmed: Number(st.confirmed || 0),
            };
          });
        }
      } catch (err) {
        this.logger.warn(`Failed to aggregate guest stats for user ${userId}: ${err.message}`);
      }
    }

    if (invitationIds.length > 0 && typeof this.guestMessageRepo?.createQueryBuilder === 'function') {
      try {
        const wishStats = await this.guestMessageRepo
          .createQueryBuilder('gm')
          .select('gm.invitationId', 'invitationId')
          .addSelect('COUNT(*)', 'total')
          .where('gm.invitationId IN (:...invitationIds)', { invitationIds })
          .groupBy('gm.invitationId')
          .getRawMany();

        if (Array.isArray(wishStats)) {
          wishStats.forEach((ws) => {
            const invId = Number(ws.invitationId);
            wishStatsMap[invId] = Number(ws.total || 0);
          });
        }
      } catch (err) {
        this.logger.warn(`Failed to aggregate wish stats for user ${userId}: ${err.message}`);
      }
    }

    const data = raw_data.map((invitation) => {
      const sortedPayments = Array.isArray(invitation.payments)
        ? [...invitation.payments].sort(
            (a, b) =>
              new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime(),
          )
        : [];

      const latest = sortedPayments.length > 0 ? sortedPayments[0] : null;
      const latestPayment =
        invitation.payments && invitation.payments.length > 0 && latest
          ? {
              orderId: latest.orderId,
              status: latest.status,
              amount: Number(latest.amount),
              package: latest.package,
              paymentMethod:
                latest.paymentMethod ?? latest.paymentType,
              settlementTime: latest.settlementTime,
              createdAt: latest.createdAt,
            }
          : null;

      const latestPending = sortedPayments.find(
        (p) => p.status === 'pending' || p.status === PaymentStatus.PENDING,
      );

      const paymentStatus = invitation.isPublished
        ? 'settled'
        : latestPending
          ? 'pending'
          : 'unpaid';

      const latestOrderId = latestPayment?.orderId ?? null;

      const settledPayment = invitation.payments?.find(
        (p) =>
          p.status === 'settlement' ||
          p.status === 'capture' ||
          p.status === 'success',
      );
      const baseDate =
        settledPayment?.settlementTime ||
        invitation.updatedAt ||
        invitation.createdAt ||
        new Date();
      const expiresAt = invitation.isPublished
        ? new Date(
            new Date(baseDate).getTime() + 366 * 24 * 60 * 60 * 1000,
          ).toISOString()
        : null;

      return {
        ...invitation,
        package: invitation.package || 'basic',
        payments: sortedPayments,
        latestPayment,
        paymentStatus,
        latestOrderId,
        latestPaymentStatus: latestPayment?.status || null,
        expiresAt,
        templateDesignId: invitation.templateDesignId,
        templateName:
          invitation.templateName || invitation.templateDesign?.name || '',
        isPublished: invitation.isPublished,
        is_published: invitation.isPublished,
        groomPhotoUrl: invitation.groomPhotoUrl || '',
        photoCoupleUrl: invitation.photoCoupleUrl || '',
        quoteType: invitation.quoteType || 'default',
        isSingleEvent: invitation.isSingleEvent ?? true,
        encryptedGuestName: invitation.encryptedGuestName,
        socialMediaBrides: invitation.socialMediaBrides || {},
        socialMediaGroom: invitation.socialMediaGroom || {},
        videoPrewedding: invitation.videoPrewedding || '',
        turutMengundang: invitation.turutMengundang || '',
        footerText: invitation.footerText || '',
        enableCover: invitation.enableCover ?? true,
        guestCount: guestStatsMap[invitation.id]?.total ?? 0,
        confirmedGuestCount: guestStatsMap[invitation.id]?.confirmed ?? 0,
        wishesCount: wishStatsMap[invitation.id] ?? 0,
      };
    });

    return {
      data,
      total,
      page,
      limit,
      last_page: Math.ceil(total / limit),
    };
  }

  async findOneById(id: number, user: User): Promise<Invitation> {
    const invitation = await this.invitationRepo.findOne({
      where: { id },
      relations: ['user', 'templateDesign'],
    });

    if (!invitation) throw new NotFoundException('Invitation not found');

    if (Number(invitation.user?.id) !== Number(user.id)) {
      throw new ForbiddenException('You are not the owner of this invitation');
    }

    return invitation;
  }

  async update(
    id: number,
    dto: UpdateInvitationDto,
    user: User,
  ): Promise<Invitation> {
    const invitation = await this.findOneById(id, user);
    this.logger.log(`Updating invitation invitationId=${id}`);

    const oldSlug = invitation.slug;
    const oldSubdomain = invitation.subdomain;

    // Custom music gating on update — by effective package tier, not template.
    if (dto.isCustomMusic === true) {
      const effectivePkg = dto.package ?? invitation.package;
      if (!this.featuresFor(effectivePkg).customMusic) {
        throw new ForbiddenException(
          'Musik custom hanya tersedia untuk paket Premium & Eksklusif.',
        );
      }
    }

    const wasPublished = invitation.isPublished;

    // Publishing and the paid tier are owned by payment settlement. Without
    // this, PATCH {isPublished: true, package: 'eksklusif'} skips checkout.
    // Legitimate settlement proves user authenticity: do not block publication on unverified email if paid.
    const hasPaid = await this.hasSuccessfulPayment(invitation.id);
    if (dto.isPublished === true && !invitation.isPublished && !hasPaid) {
      await this.assertEmailVerified(user.id);
      throw new ForbiddenException(
        'Selesaikan pembayaran untuk mempublikasikan undangan.',
      );
    }
    if (hasPaid && dto.package !== undefined) {
      delete dto.package; // tier is locked to what was paid
    }

    if (dto.slug && dto.slug !== invitation.slug) {
      const existing = await this.invitationRepo.findOne({
        where: { slug: dto.slug },
      });
      if (existing) {
        throw new BadRequestException(
          'Slug sudah digunakan oleh undangan lain',
        );
      }
    }

    // Custom subdomain change. '' / null clears it; any value is validated.
    let nextSubdomain: string | null | undefined;
    if (dto.subdomain !== undefined) {
      if (dto.subdomain) {
        // Effective tier = incoming package, else the invitation's current tier.
        this.assertSubdomainAllowed(dto.package ?? invitation.package);
        nextSubdomain = await this.resolveSubdomain(dto.subdomain, invitation.id);
      } else {
        nextSubdomain = null;
      }
      delete dto.subdomain; // prevent raw value leaking via Object.assign
    }

    Object.assign(invitation, dto);

    if (dto.isPublished === true && !wasPublished && !invitation.publishedAt) {
      invitation.publishedAt = new Date();
    }

    if (nextSubdomain !== undefined) {
      invitation.subdomain = nextSubdomain;
    }

    // Re-gate gallery against the effective tier (strips/truncates on downgrade).
    invitation.galleryImages = this.applyGalleryPolicy(
      dto.package ?? invitation.package,
      invitation.galleryImages,
    );

    // Ensure Unified Logic for Events on Update
    if (invitation.mergeEvents) {
      // If we are updating and mergeEvents is true (or became true), sync them.
      // We prioritize the one that was actively updated in this DTO if possible.
      if (dto.akadLocation) {
        invitation.resepsiLocation = invitation.akadLocation;
      } else if (dto.resepsiLocation) {
        invitation.akadLocation = invitation.resepsiLocation;
      } else {
        // If neither specific location was updated but mergeEvents is true,
        // we sync them to be consistent (e.g. copy akad to resepsi).
        invitation.resepsiLocation = invitation.akadLocation;
      }
    }
    this.validateEventSchedule(
      invitation.akadLocation,
      invitation.resepsiLocation,
      invitation.mergeEvents,
    );

    const saved = await this.invitationRepo.save(invitation);
    this.invalidatePublicCache(oldSlug, oldSubdomain);
    this.invalidatePublicCache(saved.slug, saved.subdomain);
    this.logger.log(
      `Invitation updated invitationId=${saved.id} slug=${saved.slug} isPublished=${saved.isPublished}`,
    );
    return saved;
  }

  private async hasSuccessfulPayment(invitationId: number): Promise<boolean> {
    const count = await this.paymentRepo.count({
      where: { invitationId, status: PaymentStatus.SUCCESS },
    });
    return count > 0;
  }

  private async assertEmailVerified(userId: number) {
    const user = await this.userRepo.findOne({
      where: { id: userId },
      select: ['id', 'emailVerifiedAt', 'provider'],
    });

    if (user?.provider === 'google' || user?.emailVerifiedAt) {
      return;
    }

    throw new ForbiddenException(
      'Verifikasi email diperlukan sebelum publish undangan.',
    );
  }

  async remove(id: number, user: User): Promise<void> {
    const invitation = await this.findOneById(id, user);
    await this.invitationRepo.remove(invitation);
    this.invalidatePublicCache(invitation.slug, invitation.subdomain);
  }

  async findBySlugForOwner(slug: string, userId: number): Promise<any> {
    const invitation = await this.invitationRepo.findOne({
      where: { slug },
      relations: ['user', 'templateDesign'],
    });

    if (!invitation) {
      throw new NotFoundException('Invitation not found');
    }

    if (Number(invitation.user?.id) !== Number(userId)) {
      throw new ForbiddenException('You are not the owner of this invitation');
    }

    return this.buildInvitationResponse(invitation);
  }

  async findBySlug(slug: string): Promise<any> {
    const cacheKey = `slug:${slug}`;
    const cached = this.getFromPublicCache(cacheKey);
    if (cached) {
      void this.logActivity(cached.invitation, null, ActivityAction.VIEW);
      return cached.response;
    }

    this.logger.log(`Public invitation requested slug=${slug}`);
    const invitation = await this.invitationRepo.findOne({
      where: { slug },
      relations: ['templateDesign'],
    });

    if (!invitation) {
      throw new NotFoundException('Invitation not found');
    }

    if (!invitation.isPublished) {
      this.logger.warn(
        `Public invitation blocked unpublished slug=${slug} invitationId=${invitation.id}`,
      );
      throw new ForbiddenException('Undangan belum dipublikasikan');
    }

    if (!invitation.isGuestPublic) {
      throw new ForbiddenException(
        'Undangan ini privat. Gunakan link undangan khusus dari pemilik.',
      );
    }

    // 3. Async Increment Views & Log Activity (Anonymous)
    void this.logActivity(invitation, null, ActivityAction.VIEW);

    const response = this.buildInvitationResponse(invitation);
    this.setInPublicCache(cacheKey, invitation, response);
    if (invitation.subdomain) {
      this.setInPublicCache(
        `subdomain:${invitation.subdomain}`,
        invitation,
        response,
      );
    }

    return response;
  }

  // Custom subdomain follows PACKAGE_FEATURES (Premium & Eksklusif). Reject Basic.
  private assertSubdomainAllowed(pkg?: InvitationPackage): void {
    if (!this.featuresFor(pkg).subdomain) {
      throw new ForbiddenException(
        'Subdomain custom hanya tersedia untuk paket Premium & Eksklusif',
      );
    }
  }

  // Normalize + validate format + enforce uniqueness. Throws on invalid/taken.
  // excludeId skips the invitation's own row (so re-saving same value is ok).
  private async resolveSubdomain(
    input: string,
    excludeId?: number,
  ): Promise<string> {
    const normalized = normalizeSubdomain(input);
    const format = validateSubdomainFormat(normalized);
    if (!format.valid) {
      throw new BadRequestException(format.reason || 'Subdomain tidak valid');
    }

    const existing = await this.invitationRepo.findOne({
      where: excludeId
        ? { subdomain: normalized, id: Not(excludeId) }
        : { subdomain: normalized },
      select: ['id'],
    });
    if (existing) {
      throw new BadRequestException(
        'Subdomain sudah digunakan oleh undangan lain',
      );
    }

    return normalized;
  }

  // Non-throwing availability check for live UI feedback at /create.
  async checkSubdomainAvailability(
    input: string,
    excludeId?: number,
  ): Promise<SubdomainCheckResult> {
    const normalized = normalizeSubdomain(input);
    const format = validateSubdomainFormat(normalized);
    if (!format.valid) {
      return { available: false, normalized, reason: format.reason };
    }

    const existing = await this.invitationRepo.findOne({
      where: excludeId
        ? { subdomain: normalized, id: Not(excludeId) }
        : { subdomain: normalized },
      select: ['id'],
    });
    if (existing) {
      return {
        available: false,
        normalized,
        reason: 'Subdomain sudah digunakan',
      };
    }

    return { available: true, normalized };
  }

  // Public resolve by subdomain (parsed from Host header by frontend/edge).
  // Mirrors findBySlug / findWithGuest: published-only, logs a view.
  async findBySubdomain(input: string, guestSlug?: string): Promise<any> {
    const normalized = normalizeSubdomain(input);
    const cleanGuestSlug = guestSlug?.trim();
    const cacheKey = `subdomain:${normalized}`;

    if (!cleanGuestSlug) {
      const cached = this.getFromPublicCache(cacheKey);
      if (cached) {
        void this.logActivity(cached.invitation, null, ActivityAction.VIEW);
        return cached.response;
      }
    }

    this.logger.log(
      `Public invitation requested subdomain=${normalized}${cleanGuestSlug ? ` guest=${cleanGuestSlug}` : ''}`,
    );

    const invitation = await this.invitationRepo.findOne({
      where: { subdomain: normalized },
      relations: ['templateDesign'],
    });

    if (!invitation) {
      throw new NotFoundException('Invitation not found');
    }

    if (!invitation.isPublished) {
      this.logger.warn(
        `Public invitation blocked unpublished subdomain=${normalized} invitationId=${invitation.id}`,
      );
      throw new ForbiddenException('Undangan belum dipublikasikan');
    }

    if (cleanGuestSlug) {
      const guest = await this.guestRepo.findOne({
        where: [
          { accessToken: cleanGuestSlug, invitation: { id: invitation.id } },
          ...(invitation.isGuestPublic
            ? [{ slug: cleanGuestSlug, invitation: { id: invitation.id } }]
            : []),
        ],
      });
      if (!guest) throw new NotFoundException('Guest not found');

      const needsUpdate = !guest.firstVisitAt;
      guest.visitCount = (guest.visitCount || 0) + 1;
      if (!guest.firstVisitAt) {
        guest.firstVisitAt = new Date();
      }
      if (!guest.accessToken) {
        guest.accessToken = randomBytes(24).toString('base64url');
      }
      await this.guestRepo.save(guest);

      void this.logActivity(invitation, guest.name, ActivityAction.VIEW);

      return {
        invitation: this.buildInvitationResponse(invitation),
        guest: {
          id: guest.id,
          name: guest.name,
          slug: guest.slug,
          accessToken: guest.accessToken,
          group: guest.group,
          degree: guest.degree,
        },
        tracked: { updatedFirstVisit: needsUpdate },
      };
    }

    if (!invitation.isGuestPublic) {
      throw new ForbiddenException(
        'Undangan ini privat. Gunakan link undangan khusus dari pemilik.',
      );
    }

    void this.logActivity(invitation, null, ActivityAction.VIEW);

    const response = this.buildInvitationResponse(invitation);
    this.setInPublicCache(cacheKey, invitation, response);
    if (invitation.slug) {
      this.setInPublicCache(`slug:${invitation.slug}`, invitation, response);
    }

    return response;
  }

  // Templates read story.description / story.image; older rows stored
  // content / images (and the DTO used to strip image), so map both.
  private normalizeLoveStory(loveStory: unknown): unknown {
    if (!Array.isArray(loveStory)) return loveStory;
    return loveStory.map((item: Record<string, unknown>) =>
      item && typeof item === 'object'
        ? {
            ...item,
            description: item.description ?? item.content ?? '',
            image: item.image ?? item.images ?? item.photo ?? '',
          }
        : item,
    );
  }

  // Studio editor uses bankLogo; legacy/admin rows may hold bankLogoUrl.
  private normalizeBankAccounts(
    bankAccounts: Invitation['bankAccounts'] | null,
  ): Invitation['bankAccounts'] {
    return (bankAccounts || []).map((b) => ({
      ...b,
      bankLogo: b.bankLogo ?? b.bankLogoUrl ?? '',
    }));
  }

  private buildInvitationResponse(invitation: Invitation): any {
    // Read-path gating is the authoritative backstop: features are served
    // per the invitation's paid tier, regardless of what got stored while
    // editing (package is only locked at payment settlement).
    const features = this.featuresFor(invitation.package);
    const serveCustomMusic = features.customMusic && invitation.isCustomMusic;
    return {
      id: invitation.id,
      title: invitation.title,
      slug: invitation.slug,
      subdomain: invitation.subdomain || null,
      package: invitation.package,
      template_slug: invitation.templateDesign?.slug || null,
      price: Number(invitation.templateDesign?.price || 0),
      content: {
        templateDesignId: invitation.templateDesignId,
        templateName: invitation.templateName,
        templatePrice: Number(invitation.templateDesign?.price || 0),
        coupleName: invitation.coupleName,
        groomName: invitation.groomName,
        brideName: invitation.brideName,
        quoteSource: invitation.quoteSource,
        quoteType: invitation.quoteType,
        quoteText: invitation.quoteText,
        religion: invitation.religion ?? null,
        loveStory: this.normalizeLoveStory(invitation.loveStory),
        // Custom (uploaded) music only plays on tiers that allow it.
        musicChoice:
          invitation.isCustomMusic && !features.customMusic
            ? null
            : invitation.musicChoice,
        isCustomMusic: serveCustomMusic,
        bridePhotoUrl: invitation.bridePhotoUrl,
        groomPhotoUrl: invitation.groomPhotoUrl,
        photoCoupleUrl: invitation.photoCoupleUrl,
        videoPrewedding: invitation.videoPrewedding,
        designSettings: invitation.designSettings || {},
        dateTime: invitation.dateTime,
        akadLocation: invitation.akadLocation,
        resepsiLocation: invitation.resepsiLocation,
        isSingleEvent: invitation.isSingleEvent,
        mergeEvents: invitation.mergeEvents,
        floorPlanImageUrl: invitation.floorPlanImageUrl,
        qrisImageUrl:
          invitation.qrisImageUrl ||
          invitation.designSettings?.qrisImageUrl ||
          null,
        menu: invitation.menu,
        galleryImages: this.applyGalleryPolicy(
          invitation.package,
          invitation.galleryImages,
        ),
        giftDeliveryAddress: invitation.giftDeliveryAddress,
        eWalletLink: invitation.eWalletLink,
        bankAccounts: this.normalizeBankAccounts(invitation.bankAccounts),
        socialMedia: invitation.socialMedia,
        socialMediaBrides: invitation.socialMediaBrides,
        socialMediaGroom: invitation.socialMediaGroom,
        parents: invitation.parents,
        turutMengundang: invitation.turutMengundang,
        liveStreamingLink: invitation.liveStreamingLink,
        dressCode: invitation.dressCode || '',
        footerText: invitation.footerText,
        enableCover: invitation.enableCover,
        enableGuestMessage: invitation.enableGuestMessage,
        selectedSections: invitation.selectedSections,
        whatsappMessageTemplate: invitation.whatsappMessageTemplate,
      },
      // Watermark is a tier feature now: Basic shows branding, Premium/Eksklusif hide it.
      show_branding: features.watermark,
      is_published: invitation.isPublished,
    };
  }

  // Effective feature set for a tier. Falls back to Basic when tier is missing.
  private featuresFor(pkg?: InvitationPackage): PackageFeatures {
    return (
      PACKAGE_FEATURES[pkg ?? InvitationPackage.BASIC] ??
      PACKAGE_FEATURES[InvitationPackage.BASIC]
    );
  }

  // Enforce gallery access + photo cap for a tier. Basic gets none.
  private applyGalleryPolicy(
    pkg: InvitationPackage | undefined,
    images?: string[],
  ): string[] {
    const f = this.featuresFor(pkg);
    if (!f.gallery) return [];
    const list = images || [];
    return f.galleryLimit > 0 ? list.slice(0, f.galleryLimit) : list;
  }

  async findWithGuest(invitationSlug: string, guestSlug: string) {
    this.logger.log(
      `Guest invitation requested invitationSlug=${invitationSlug}`,
    );
    const invitation = await this.invitationRepo.findOne({
      where: { slug: invitationSlug },
      relations: ['templateDesign'],
    });

    if (!invitation) throw new NotFoundException('Invitation not found');

    if (!invitation.isPublished) {
      this.logger.warn(
        `Guest invitation blocked unpublished invitationSlug=${invitationSlug} invitationId=${invitation.id}`,
      );
      throw new ForbiddenException('Undangan belum dipublikasikan');
    }

    const guest = await this.guestRepo.findOne({
      where: [
        { accessToken: guestSlug, invitation: { id: invitation.id } },
        ...(invitation.isGuestPublic
          ? [{ slug: guestSlug, invitation: { id: invitation.id } }]
          : []),
      ],
    });
    if (!guest) throw new NotFoundException('Guest not found');

    // track first visit and increment visit count
    const needsUpdate = !guest.firstVisitAt;
    guest.visitCount = (guest.visitCount || 0) + 1;
    if (!guest.firstVisitAt) {
      guest.firstVisitAt = new Date();
    }
    if (!guest.accessToken) {
      guest.accessToken = randomBytes(24).toString('base64url');
    }
    await this.guestRepo.save(guest);

    // 4. Async Increment Views & Log Activity (Named Guest)
    void this.logActivity(invitation, guest.name, ActivityAction.VIEW);

    return {
      invitation: this.buildInvitationResponse(invitation),
      guest: {
        id: guest.id,
        name: guest.name,
        slug: guest.slug,
        accessToken: guest.accessToken,
        group: guest.group,
        degree: guest.degree,
      },
      tracked: { updatedFirstVisit: needsUpdate },
    };
  }

  async getLiveScreenFeed(
    slug: string,
    options?: { preview?: boolean; ifNoneMatch?: string },
  ): Promise<{
    notModified?: boolean;
    etag: string;
    invitation?: any;
    recentCheckIns?: Guest[];
    recentWishes?: GuestMessage[];
    stats?: {
      totalGuests: number;
      totalCheckedIn: number;
      totalWishes: number;
    };
    serverTime?: string;
  }> {
    this.logger.log(
      `Live screen feed requested slug=${slug} preview=${options?.preview ?? false}`,
    );

    const invitation = await this.invitationRepo.findOne({
      where: { slug },
      relations: ['templateDesign'],
    });

    if (!invitation) {
      throw new NotFoundException('Invitation not found');
    }

    if (!invitation.isPublished && !options?.preview) {
      throw new ForbiddenException(
        'Layar Sapa hanya aktif untuk undangan yang telah dipublikasikan',
      );
    }

    const [latestCheckIn, latestWish] = await Promise.all([
      this.guestRepo.findOne({
        where: {
          invitation: { id: invitation.id },
          checkedInAt: Not(IsNull()),
        },
        order: { checkedInAt: 'DESC' },
        select: ['id', 'checkedInAt'],
      }),
      this.guestMessageRepo.findOne({
        where: { invitation: { id: invitation.id }, status: 'published' },
        order: { createdAt: 'DESC' },
        select: ['id', 'createdAt'],
      }),
    ]);

    const getTimestamp = (date: Date | string | null | undefined): number => {
      if (!date) return 0;
      if (typeof (date as any).getTime === 'function') {
        return (date as any).getTime();
      }
      const parsed = new Date(date).getTime();
      return isNaN(parsed) ? 0 : parsed;
    };

    const etag = `W/"${invitation.id}-${getTimestamp(invitation.updatedAt)}-${getTimestamp(latestCheckIn?.checkedInAt)}-${getTimestamp(latestWish?.createdAt)}"`;

    if (options?.ifNoneMatch && options.ifNoneMatch === etag) {
      return { notModified: true, etag };
    }

    const [
      recentCheckIns,
      recentWishes,
      totalGuests,
      totalCheckedIn,
      totalWishes,
    ] = await Promise.all([
      this.guestRepo.find({
        where: {
          invitation: { id: invitation.id },
          checkedInAt: Not(IsNull()),
        },
        order: { checkedInAt: 'DESC' },
        take: 30,
      }),
      this.guestMessageRepo.find({
        where: {
          invitation: { id: invitation.id },
          status: 'published',
        },
        order: { createdAt: 'DESC' },
        take: 30,
      }),
      this.guestRepo.count({
        where: { invitation: { id: invitation.id } },
      }),
      this.guestRepo.count({
        where: {
          invitation: { id: invitation.id },
          checkedInAt: Not(IsNull()),
        },
      }),
      this.guestMessageRepo.count({
        where: {
          invitation: { id: invitation.id },
          status: 'published',
        },
      }),
    ]);

    return {
      etag,
      invitation: this.buildInvitationResponse(invitation),
      recentCheckIns,
      recentWishes,
      stats: {
        totalGuests,
        totalCheckedIn,
        totalWishes,
      },
      serverTime: new Date().toISOString(),
    };
  }

  // Helper for Logging
  private async logActivity(
    invitation: Invitation,
    guestName: string | null,
    action: ActivityAction,
  ) {
    try {
      // Increment Views via In-Memory Buffer (SAT-75 Decouple Row-Lock)
      if (action === ActivityAction.VIEW) {
        this.recordBufferedView(invitation.id);
      }

      // Save Log
      const activity = this.activityRepo.create({
        invitation,
        guestName: guestName || null,
        action,
      });
      await this.activityRepo.save(activity);
    } catch (err) {
      this.logger.error(
        `Failed to log activity invitationId=${invitation.id} action=${action}`,
        err instanceof Error ? err.stack : String(err),
      );
      // Fail silently to not block the response
    }
  }

  private validateEventSchedule(
    akadLocation: Invitation['akadLocation'],
    resepsiLocation: Invitation['resepsiLocation'],
    mergeEvents: boolean,
  ) {
    if (mergeEvents) return;

    const akadDate = this.parseRequiredEventDate(
      akadLocation?.dateTime,
      'Tanggal Akad wajib diisi',
    );
    const resepsiDate = this.parseRequiredEventDate(
      resepsiLocation?.dateTime,
      'Tanggal Resepsi wajib diisi',
    );

    if (resepsiDate <= akadDate) {
      this.logger.warn(
        `Invalid event schedule akad=${akadDate.toISOString()} resepsi=${resepsiDate.toISOString()}`,
      );
      throw new BadRequestException(
        'Tanggal Resepsi harus setelah tanggal Akad',
      );
    }
  }

  private parseRequiredEventDate(value: unknown, message: string): Date {
    if (!value) {
      throw new BadRequestException(message);
    }

    const date = new Date(String(value));
    if (Number.isNaN(date.getTime())) {
      throw new BadRequestException(message);
    }

    return date;
  }
}
