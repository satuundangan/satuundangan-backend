import { createHash } from 'crypto';
import {
  Injectable,
  NotFoundException,
  ForbiddenException,
  BadRequestException,
  UnauthorizedException,
  BadGatewayException,
  Logger,
} from '@nestjs/common';
import { Snap } from 'midtrans-client';
import { ConfigService } from '@nestjs/config';
import { DeepPartial, Repository, DataSource } from 'typeorm';
import { Payment } from './payment.entity';
import { InjectRepository } from '@nestjs/typeorm';
import {
  MidtransNotificationPayload,
  PaymentStatus,
} from './types/payment.type';
import {
  Invitation,
  InvitationPackage,
  PACKAGE_PRICES,
  PACKAGE_LABELS,
} from '../invitation/invitation.entity';
import { User } from '../user/user.entity';
import { PromoService } from '../promo/promo.service';
import { PromoCode } from '../promo/promo-code.entity';
import { AffiliateService } from '../affiliate/affiliate.service';

const AI_CREDIT_PACKAGES: Record<
  string,
  { credits: number; amount: number; label: string }
> = {
  '1': { credits: 1, amount: 2000, label: '1 Kredit Nova' },
  '5': { credits: 5, amount: 8000, label: '5 Kredit Nova' },
  '10': { credits: 10, amount: 14000, label: '10 Kredit Nova' },
};

// Price charged when an admin checks out, to test real payments cheaply.
const ADMIN_TEST_PRICE = 1;

@Injectable()
export class PaymentService {
  private readonly logger = new Logger(PaymentService.name);
  private snap: Snap;

  constructor(
    private configService: ConfigService,
    @InjectRepository(Payment)
    private paymentRepo: Repository<Payment>,
    @InjectRepository(Invitation)
    private readonly invitationRepo: Repository<Invitation>,
    @InjectRepository(User)
    private readonly userRepo: Repository<User>,
    private readonly promoService: PromoService,
    private readonly affiliateService: AffiliateService,
    private readonly dataSource: DataSource,
  ) {
    this.snap = new Snap({
      isProduction: this.getMidtransIsProduction(),
      serverKey: this.getMidtransServerKey() || '',
      clientKey: this.getMidtransClientKey() || '',
    });
  }

  async createTransaction(
    invitationId: number,
    user: User,
    pkg: InvitationPackage,
    promoCode?: string,
    affiliateCode?: string,
    analyticsContext?: {
      gaClientId: string | null;
      acquisition: Record<string, string> | null;
    },
  ) {
    if (!pkg || !(pkg in PACKAGE_PRICES)) {
      throw new BadRequestException('Paket tidak valid');
    }
    this.logger.log(
      `Creating payment transaction invitationId=${invitationId} userId=${user.id} package=${pkg} promo=${promoCode ? 'yes' : 'no'} affiliate=${affiliateCode ? 'yes' : 'no'}`,
    );

    const invitation = await this.invitationRepo.findOne({
      where: { id: invitationId },
      relations: ['user', 'templateDesign'],
    });

    if (!invitation) {
      throw new NotFoundException('Invitation not found');
    }

    if (!invitation.user) {
      throw new BadRequestException('Invitation owner is missing');
    }

    if (Number(invitation.user.id) !== Number(user.id)) {
      throw new ForbiddenException('You are not the owner of this invitation');
    }

    let affiliateProfileId: number | null = null;
    if (affiliateCode && affiliateCode.trim()) {
      throw new BadRequestException('Kode afiliasi sedang tidak tersedia');
    }

    // Superadmin test checkout: real Midtrans flow in prod for Rp 1, no
    // promo/affiliate side effects.
    const isAdminTest = await this.isAdminUser(user.id);
    if (isAdminTest) {
      affiliateProfileId = null;
      promoCode = undefined;
    }

    // Price comes from the chosen package tier, not the template.
    let grossAmount = isAdminTest ? ADMIN_TEST_PRICE : PACKAGE_PRICES[pkg];
    if (isAdminTest) {
      this.logger.warn(
        `Admin test checkout invitationId=${invitationId} userId=${user.id} amount=${ADMIN_TEST_PRICE}`,
      );
    }
    let appliedPromo: PromoCode | undefined;
    let discountAmount = 0;

    if (promoCode) {
      const promoResult = await this.promoService.validate(
        promoCode,
        invitationId,
        grossAmount,
      );
      if (!promoResult.valid) {
        this.logger.warn(
          `Promo rejected invitationId=${invitationId} reason="${promoResult.message || 'invalid'}"`,
        );
        throw new BadRequestException(
          promoResult.message || 'Kode promo tidak valid',
        );
      }
      appliedPromo = promoResult.promoCode!;
      discountAmount = promoResult.discountAmount!;
      grossAmount = promoResult.finalPrice!;
      this.logger.log(
        `Promo applied invitationId=${invitationId} promoId=${appliedPromo.id} discount=${discountAmount} finalAmount=${grossAmount}`,
      );
    }

    const existingPendingPayment = await this.paymentRepo.findOne({
      where: {
        invitationId: invitation.id,
        status: PaymentStatus.PENDING,
      },
      order: { createdAt: 'DESC' },
    });

    const twentyThreeHoursAgo = new Date(Date.now() - 23 * 60 * 60 * 1000);
    const isTokenValid =
      existingPendingPayment &&
      existingPendingPayment.createdAt > twentyThreeHoursAgo;

    const pendingMatchesRequest =
      existingPendingPayment &&
      (!existingPendingPayment.package ||
        existingPendingPayment.package === pkg) &&
      (existingPendingPayment.promoCodeId ?? null) ===
        (appliedPromo?.id ?? null) &&
      (existingPendingPayment.amount == null ||
        Number(existingPendingPayment.amount) === Math.round(grossAmount));

    if (
      isTokenValid &&
      pendingMatchesRequest &&
      (existingPendingPayment.snapToken || existingPendingPayment.redirectUrl)
    ) {
      this.logger.log(
        `Resuming pending payment orderId=${existingPendingPayment.orderId} invitationId=${invitation.id}`,
      );
      return {
        token: existingPendingPayment.snapToken,
        redirect_url: existingPendingPayment.redirectUrl,
        order_id: existingPendingPayment.orderId,
        is_free: false,
        resumed: true,
      };
    }

    // If the user switched package tier or changed/applied a promo after
    // dismissing Snap, supersede the stale pending row and release its promo.
    if (isTokenValid && existingPendingPayment && !pendingMatchesRequest) {
      existingPendingPayment.status = PaymentStatus.EXPIRED;
      await this.paymentRepo.save(existingPendingPayment);
      if (existingPendingPayment.promoCodeId) {
        await this.promoService.release(existingPendingPayment.promoCodeId);
      }
      this.logger.log(
        `Superseded pending payment orderId=${existingPendingPayment.orderId} due to package/promo change`,
      );
    }

    if (appliedPromo) {
      const reserved = await this.promoService.tryReserve(appliedPromo.id);
      if (!reserved) {
        this.logger.warn(
          `Promo reserve failed invitationId=${invitationId} promoId=${appliedPromo.id}`,
        );
        throw new BadRequestException(
          'Kode promo sudah habis atau tidak berlaku',
        );
      }
    }

    if (grossAmount === 0) {
      const wasPublished = invitation.isPublished;
      invitation.isPublished = true;
      if (!wasPublished && !invitation.publishedAt) {
        invitation.publishedAt = new Date();
      }
      invitation.package = pkg;
      await this.invitationRepo.save(invitation);

      const payment = this.paymentRepo.create({
        orderId: `FREE-${invitation.id}-${Date.now()}`,
        amount: 0,
        name: invitation.user?.name || user.email,
        email: invitation.user?.email || user.email,
        paymentMethod: 'FREE_ACTIVATION',
        status: PaymentStatus.SUCCESS,
        paymentType: 'free',
        fraudStatus: 'accept',
        invitationId: invitation.id,
        templateDesignIdSnapshot: invitation.templateDesignId ?? null,
        settlementTime: new Date(),
        promoCodeId: appliedPromo?.id ?? null,
        discountAmount: discountAmount || null,
        affiliateProfileId: affiliateProfileId,
        package: pkg,
      } as DeepPartial<Payment>);

      await this.paymentRepo.save(payment);
      this.logger.log(
        `Free invitation activated invitationId=${invitation.id} promoId=${appliedPromo?.id ?? 'none'}`,
      );

      return {
        status: 'success',
        message: 'Invitation activated successfully (Free Template)',
        amount: 0,
        is_free: true,
        token: null,
        redirect_url: null,
      };
    }

    const serverKey = this.getMidtransServerKey();
    if (!serverKey) {
      if (appliedPromo) {
        await this.promoService.release(appliedPromo.id);
      }
      this.logger.error(
        `Midtrans server key missing invitationId=${invitation.id}`,
      );
      throw new UnauthorizedException('Midtrans server key is not configured');
    }

    const orderId = `INV-${invitation.id}-${Date.now()}`;
    const frontendUrl = this.configService.get<string>('FRONTEND_URL')!;
    const customerName = this.sanitizeMidtransText(
      invitation.user?.name || user.email || 'Customer',
      'Customer',
      255,
    );
    const customerEmail = this.sanitizeEmail(
      invitation.user?.email || user.email,
    );
    const itemName = this.sanitizeMidtransText(
      `Undangan ${PACKAGE_LABELS[pkg]}: ${invitation.title || invitation.slug || invitation.id}`,
      `Undangan ${PACKAGE_LABELS[pkg]} ${invitation.id}`,
      50,
    );

    const parameter = {
      transaction_details: {
        order_id: orderId,
        gross_amount: Math.round(grossAmount),
      },
      customer_details: {
        first_name: customerName,
        email: customerEmail,
      },
      credit_card: {
        secure: true,
      },
      item_details: [
        {
          id: `invitation-${invitation.id}`,
          price: Math.round(grossAmount),
          quantity: 1,
          name: itemName,
        },
      ],
      callbacks: {
        finish: `${frontendUrl}/payment/finish`,
        error: `${frontendUrl}/payment/error`,
        pending: `${frontendUrl}/payment/pending`,
      },
    };

    let transaction: { token: string; redirect_url: string };
    try {
      transaction = await this.snap.createTransaction(parameter);
    } catch (err) {
      if (appliedPromo) {
        await this.promoService.release(appliedPromo.id);
      }
      this.logger.error(
        `Midtrans create transaction failed orderId=${orderId} invitationId=${invitation.id}: ${this.getMidtransErrorMessage(err)}`,
      );
      throw new BadGatewayException(this.getMidtransErrorMessage(err));
    }

    const payment = this.paymentRepo.create({
      orderId,
      amount: grossAmount,
      name: customerName,
      email: customerEmail,
      paymentMethod: 'midtrans',
      status: PaymentStatus.PENDING,
      paymentType: null,
      fraudStatus: null,
      invitationId: invitation.id,
      templateDesignIdSnapshot: invitation.templateDesignId ?? null,
      transactionId: null,
      snapToken: transaction.token,
      redirectUrl: transaction.redirect_url,
      promoCodeId: appliedPromo?.id ?? null,
      discountAmount: discountAmount || null,
      affiliateProfileId: affiliateProfileId,
      package: pkg,
      gaClientId: analyticsContext?.gaClientId ?? null,
      acquisition: analyticsContext?.acquisition ?? null,
    } as DeepPartial<Payment>);

    await this.paymentRepo.save(payment);
    this.logger.log(
      `Payment transaction created orderId=${orderId} invitationId=${invitation.id} amount=${grossAmount} promoId=${appliedPromo?.id ?? 'none'}`,
    );

    return {
      token: transaction.token,
      redirect_url: transaction.redirect_url,
      order_id: orderId,
      is_free: false,
    };
  }

  private async isAdminUser(userId: number): Promise<boolean> {
    const found = await this.userRepo.findOne({
      where: { id: userId },
      select: ['id', 'isAdmin'],
    });
    return !!found?.isAdmin;
  }

  async handleMidtransNotification(payload: MidtransNotificationPayload) {
    this.logger.log(
      `Midtrans notification received orderId=${payload.order_id} transactionStatus=${payload.transaction_status} statusCode=${payload.status_code}`,
    );

    const serverKey = this.getMidtransServerKey();
    if (!serverKey) {
      this.logger.error('Midtrans notification rejected: server key missing');
      throw new UnauthorizedException('Midtrans server key is not configured');
    }

    const expectedSignature = createHash('sha512')
      .update(
        `${payload.order_id}${payload.status_code}${payload.gross_amount}${serverKey}`,
      )
      .digest('hex');

    if (payload.signature_key !== expectedSignature) {
      this.logger.warn(
        `Midtrans notification rejected: invalid signature orderId=${payload.order_id}`,
      );
      throw new UnauthorizedException('Invalid Midtrans signature');
    }

    let result!: { orderId: string; updatedStatus: PaymentStatus | string };
    let promoIdToRelease: number | null = null;
    let settledPaymentForMixpanel: Payment | null = null;

    await this.dataSource.transaction(async (manager) => {
      const paymentRepo = manager.getRepository(Payment);

      // Locked, fresh read. MySQL REPEATABLE READ would hand back a stale
      // snapshot without this lock; the lock is what serializes concurrent
      // webhook deliveries for the same order_id.
      const payment = await paymentRepo.findOne({
        where: { orderId: payload.order_id },
        lock: { mode: 'pessimistic_write' },
      });

      if (!payment) {
        this.logger.warn(
          `Midtrans notification payment not found orderId=${payload.order_id}`,
        );
        throw new NotFoundException(
          `Payment with order_id ${payload.order_id} not found`,
        );
      }

      const previousStatus = payment.status;
      const mappedStatus = this.mapMidtransStatus(payload);

      // Terminal-state guard: a settled payment is never modified by any
      // subsequent webhook (duplicate settlement, late expire/cancel/deny).
      if (previousStatus === PaymentStatus.SUCCESS) {
        this.logger.warn(
          `Ignoring ${payload.transaction_status} for already settled payment orderId=${payment.orderId}`,
        );
        result = { orderId: payment.orderId, updatedStatus: previousStatus };
        return; // no writes
      }

      payment.transactionId =
        payload.transaction_id ?? payment.transactionId ?? null;
      payment.paymentMethod = 'midtrans';
      payment.paymentType =
        payload.payment_type ?? payment.paymentType ?? null;
      payment.fraudStatus = payload.fraud_status ?? null;
      payment.status = mappedStatus;

      if (mappedStatus === PaymentStatus.SUCCESS) {
        const settlementAt =
          payload.settlement_time || payload.transaction_time || null;
        payment.settlementTime = settlementAt
          ? new Date(settlementAt)
          : new Date();

        if (
          payment.purpose === 'ai_credits' &&
          payment.userId &&
          payment.aiCreditsAmount
        ) {
          await paymentRepo.save(payment);
          // previousStatus is the true committed status thanks to the
          // lock — this is what stops a duplicate settlement webhook from
          // double-crediting.
          if (previousStatus !== PaymentStatus.SUCCESS) {
            await manager
              .getRepository(User)
              .increment(
                { id: payment.userId! },
                'aiCredits',
                payment.aiCreditsAmount!,
              );
            this.logger.log(
              `AI credits added from payment orderId=${payment.orderId} userId=${payment.userId} credits=${payment.aiCreditsAmount}`,
            );
          }
          result = { orderId: payment.orderId, updatedStatus: payment.status };
          return;
        }

        // D-12: invitation publish + payment save + commission credit stay
        // in ONE transaction.
        if (payment.invitationId) {
          const invitation = await manager.getRepository(Invitation).findOne({
            where: { id: payment.invitationId },
          });
          if (invitation) {
            const wasPublished = invitation.isPublished;
            invitation.isPublished = true;
            if (!wasPublished && !invitation.publishedAt) {
              invitation.publishedAt = new Date();
            }
            if (payment.package) {
              invitation.package = payment.package;
            }
            await manager.getRepository(Invitation).save(invitation);
            this.logger.log(
              `Invitation published from payment orderId=${payment.orderId} invitationId=${invitation.id} package=${payment.package ?? 'n/a'}`,
            );
          }
        }

        // ORDER IS LOAD-BEARING: save BEFORE creditCommission.
        // creditCommission writes commissionCredited=true via
        // paymentRepo.update, which does not refresh this in-memory
        // object; saving after would clobber it.
        await paymentRepo.save(payment);
        if (payment.affiliateProfileId) {
          await this.affiliateService.creditCommission(payment.id, manager);
        }

        this.logger.log(
          `Payment status updated orderId=${payment.orderId} previousStatus=${previousStatus} newStatus=${payment.status}`,
        );
        settledPaymentForMixpanel = payment;
        result = { orderId: payment.orderId, updatedStatus: payment.status };
        return;
      }

      if (
        previousStatus === PaymentStatus.PENDING &&
        [
          PaymentStatus.EXPIRED,
          PaymentStatus.FAILURE,
          PaymentStatus.FAILED,
        ].includes(mappedStatus) &&
        payment.promoCodeId
      ) {
        promoIdToRelease = payment.promoCodeId; // released AFTER commit, see below
      }

      await paymentRepo.save(payment);
      this.logger.log(
        `Payment status updated orderId=${payment.orderId} previousStatus=${previousStatus} newStatus=${payment.status}`,
      );
      result = { orderId: payment.orderId, updatedStatus: payment.status };
    });

    if (promoIdToRelease !== null) {
      await this.promoService.release(promoIdToRelease);
      this.logger.log(
        `Promo reservation released after payment failure promoId=${promoIdToRelease}`,
      );
    }

    if (settledPaymentForMixpanel) {
      void this.trackMixpanelPurchase(settledPaymentForMixpanel);
    }

    return result;
  }

  private async trackMixpanelPurchase(payment: Payment): Promise<void> {
    const token =
      this.configService.get<string>('MIXPANEL_TOKEN') ||
      (process.env.NODE_ENV === 'production'
        ? '6930e65c99814590474a355354a87d03'
        : '');
    if (!token || !payment?.userId) return;

    try {
      const eventPayload = [
        {
          event: 'Payment - Completed',
          properties: {
            token,
            distinct_id: String(payment.userId),
            time: Math.floor(Date.now() / 1000),
            $insert_id: `purchase-${payment.orderId}`,
            transaction_id: payment.orderId,
            invitation_id: payment.invitationId ?? undefined,
            package: payment.package ?? undefined,
            amount: Number(payment.amount) || 0,
            currency: 'IDR',
            payment_type: payment.paymentType || 'midtrans',
            payment_status: payment.status,
            source: 'midtrans_webhook',
            is_free: false,
            event_schema_version: '2',
            environment: process.env.NODE_ENV === 'production' ? 'production' : 'development',
          },
        },
      ];
      await fetch('https://api.mixpanel.com/track', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'text/plain',
        },
        body: JSON.stringify(eventPayload),
      });
    } catch (err) {
      this.logger.warn(
        `Mixpanel webhook track skipped orderId=${payment.orderId}: ${(err as Error)?.message || 'unknown'}`,
      );
    }
  }

  async createAiCreditTransaction(packageId: string, user: User) {
    const pkg = AI_CREDIT_PACKAGES[packageId];
    if (!pkg) {
      throw new BadRequestException('Paket kredit tidak valid');
    }

    const serverKey = this.getMidtransServerKey();
    if (!serverKey) {
      throw new UnauthorizedException('Midtrans server key is not configured');
    }

    const orderId = `AI-CREDIT-${user.id}-${packageId}-${Date.now()}`;
    const frontendUrl = this.configService.get<string>('FRONTEND_URL')!;

    const parameter = {
      transaction_details: { order_id: orderId, gross_amount: pkg.amount },
      customer_details: {
        first_name: this.sanitizeMidtransText(user.name, 'Customer', 255),
        email: this.sanitizeEmail(user.email),
      },
      credit_card: { secure: true },
      item_details: [
        {
          id: `ai-credits-${packageId}`,
          price: pkg.amount,
          quantity: 1,
          name: pkg.label,
        },
      ],
      callbacks: {
        finish: `${frontendUrl}/payment/finish`,
        error: `${frontendUrl}/payment/error`,
        pending: `${frontendUrl}/payment/pending`,
      },
    };

    let transaction: { token: string; redirect_url: string };
    try {
      transaction = await this.snap.createTransaction(parameter);
    } catch (err) {
      throw new BadGatewayException(this.getMidtransErrorMessage(err));
    }

    const payment = this.paymentRepo.create({
      orderId,
      amount: pkg.amount,
      name: this.sanitizeMidtransText(user.name, 'Customer', 255),
      email: this.sanitizeEmail(user.email),
      paymentMethod: 'midtrans',
      status: PaymentStatus.PENDING,
      snapToken: transaction.token,
      redirectUrl: transaction.redirect_url,
      purpose: 'ai_credits',
      aiCreditsAmount: pkg.credits,
      userId: user.id,
    } as DeepPartial<Payment>);

    await this.paymentRepo.save(payment);
    this.logger.log(
      `AI credit transaction created orderId=${orderId} userId=${user.id} package=${packageId}`,
    );

    return {
      token: transaction.token,
      redirect_url: transaction.redirect_url,
      order_id: orderId,
    };
  }

  async addAiCredits(userId: number, credits: number): Promise<void> {
    await this.userRepo.increment({ id: userId }, 'aiCredits', credits);
    this.logger.log(`AI credits added userId=${userId} amount=${credits}`);
  }

  async getPaymentStatus(orderId: string) {
    const payment = await this.paymentRepo.findOne({
      where: { orderId },
      relations: ['invitation'],
    });

    if (!payment) {
      throw new NotFoundException(`Payment with order_id ${orderId} not found`);
    }

    return {
      orderId: payment.orderId,
      status: payment.status,
      invitationSlug: payment.invitation?.slug ?? null,
      invitationTitle: payment.invitation?.title ?? null,
      amount: Number(payment.amount),
      package: payment.package ?? payment.invitation?.package ?? 'basic',
      paymentMethod: payment.paymentMethod ?? payment.paymentType ?? null,
      customerName: payment.name,
      customerEmail: payment.email,
      settlementTime: payment.settlementTime ?? null,
      createdAt: payment.createdAt,
      snapToken: payment.snapToken,
      redirectUrl: payment.redirectUrl,
    };
  }

  async simulatePayment(
    invitationId: number,
    status: PaymentStatus,
    user: User,
  ) {
    // Dev/sandbox only: in production this would publish without paying.
    if (this.getMidtransIsProduction()) {
      throw new ForbiddenException(
        'Simulasi pembayaran tidak tersedia di production.',
      );
    }

    const payment = await this.paymentRepo.findOne({
      where: { invitationId },
      order: { createdAt: 'DESC' },
      relations: ['invitation', 'invitation.user'],
    });

    if (!payment) {
      throw new NotFoundException(
        'No payment record found for this invitation to simulate.',
      );
    }

    if (Number(payment.invitation.user.id) !== Number(user.id)) {
      throw new ForbiddenException('You are not the owner of this invitation');
    }

    payment.status = status;
    payment.paymentType = 'simulation';

    if (status === PaymentStatus.SUCCESS) {
      payment.settlementTime = new Date();
      await this.dataSource.transaction(async (manager) => {
        if (payment.invitation) {
          const wasPublished = payment.invitation.isPublished;
          payment.invitation.isPublished = true;
          if (!wasPublished && !payment.invitation.publishedAt) {
            payment.invitation.publishedAt = new Date();
          }
          if (payment.package) {
            payment.invitation.package = payment.package;
          }
          await manager.getRepository(Invitation).save(payment.invitation);
        }
        await manager.getRepository(Payment).save(payment);
        if (payment.affiliateProfileId) {
          await this.affiliateService.creditCommission(payment.id, manager);
        }
      });
      return payment;
    }

    return this.paymentRepo.save(payment);
  }

  private mapMidtransStatus(
    payload: MidtransNotificationPayload,
  ): PaymentStatus {
    if (payload.transaction_status === 'capture') {
      if (
        payload.payment_type === 'credit_card' &&
        payload.fraud_status === 'challenge'
      ) {
        return PaymentStatus.PENDING;
      }

      return PaymentStatus.SUCCESS;
    }

    if (payload.transaction_status === 'settlement') {
      return PaymentStatus.SUCCESS;
    }

    if (
      payload.transaction_status === 'pending' ||
      payload.transaction_status === 'authorize'
    ) {
      return PaymentStatus.PENDING;
    }

    if (payload.transaction_status === 'expire') {
      return PaymentStatus.EXPIRED;
    }

    if (
      payload.transaction_status === 'deny' ||
      payload.transaction_status === 'cancel' ||
      payload.transaction_status === 'failure'
    ) {
      return PaymentStatus.FAILURE;
    }

    return PaymentStatus.PENDING;
  }

  private getMidtransServerKey(): string | null {
    return (
      this.configService.get<string>('MIDTRANS_SERVER_KEY') ||
      this.configService.get<string>('MERCHANT_SERVER_KEY') ||
      this.configService.get<string>('SERVER_KEY') ||
      null
    );
  }

  private getMidtransClientKey(): string | null {
    return (
      this.configService.get<string>('MIDTRANS_CLIENT_KEY') ||
      this.configService.get<string>('MERCHANT_CLIENT_KEY') ||
      this.configService.get<string>('CLIENT_KEY') ||
      null
    );
  }

  private getMidtransIsProduction(): boolean {
    return (
      this.configService.get<string>('MIDTRANS_IS_PRODUCTION') === 'true' ||
      this.configService.get('NODE_ENV') === 'production'
    );
  }

  private sanitizeMidtransText(
    value: unknown,
    fallback: string,
    maxLength: number,
  ): string {
    const text = String(value ?? '')
      .replace(/[^\p{L}\p{N}\s.,&'()/-]/gu, ' ')
      .replace(/\s+/g, ' ')
      .trim();

    return (text || fallback).slice(0, maxLength);
  }

  private sanitizeEmail(value: unknown): string {
    const email = String(value ?? '').trim();
    return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)
      ? email.slice(0, 255)
      : 'customer@satuundangan.id';
  }

  private getMidtransErrorMessage(err: unknown): string {
    const response = err as {
      ApiResponse?: { error_messages?: string[] };
      response?: { data?: { error_messages?: string[]; message?: string } };
      message?: string;
    };

    const messages =
      response?.ApiResponse?.error_messages ||
      response?.response?.data?.error_messages;

    if (Array.isArray(messages) && messages.length) {
      return `Gagal membuat transaksi Midtrans: ${messages.join(', ')}`;
    }

    const message = response?.response?.data?.message || response?.message;
    return message
      ? `Gagal membuat transaksi Midtrans: ${message}`
      : 'Gagal membuat transaksi Midtrans';
  }
}
