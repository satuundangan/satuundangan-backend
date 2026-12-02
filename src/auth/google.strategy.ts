import { Injectable, Logger } from '@nestjs/common';
import { PassportStrategy } from '@nestjs/passport';
import { Strategy, VerifiedCallback } from 'passport-google-oauth20';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { ConfigService } from '@nestjs/config';
import { User } from '../user/user.entity';

@Injectable()
export class GoogleStrategy extends PassportStrategy(Strategy, 'google') {
  private readonly logger = new Logger(GoogleStrategy.name);

  constructor(
    @InjectRepository(User) private readonly userRepo: Repository<User>,
    private readonly config: ConfigService,
  ) {
    super({
      clientID: config.get<string>('GOOGLE_CLIENT_ID'),
      clientSecret: config.get<string>('GOOGLE_CLIENT_SECRET'),
      callbackURL: config.get<string>('GOOGLE_CALLBACK_URL'),
      scope: ['email', 'profile'],
    });
  }

  async validate(
    accessToken: string,
    refreshToken: string,
    profile: any,
    done: VerifiedCallback,
  ): Promise<any> {
    // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
    const { emails, displayName, photos } = profile;
    // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
    const email = emails?.[0]?.value;
    const avatar = photos?.[0]?.value;

    // Cari user di DB
    let user = await this.userRepo.findOne({ where: { email } });
    const isNewUser = !user;

    if (!user) {
      user = this.userRepo.create({
        name: displayName,
        email,
        provider: 'google',
        password: null,
        avatar,
        emailVerifiedAt: new Date(),
      });
      user = await this.userRepo.save(user);
    } else if (!user.avatar && avatar) {
      user.avatar = avatar;
      if (!user.emailVerifiedAt) user.emailVerifiedAt = new Date();
      await this.userRepo.save(user);
    } else if (!user.emailVerifiedAt) {
      user.emailVerifiedAt = new Date();
      await this.userRepo.save(user);
    }

    this.logger.log(`Google user authenticated: ${email}`);
    // Passed as Passport auth info (req.authInfo) so the redirect can tell the
    // frontend this was a sign-up, not a returning login.
    done(null, user, { isNewUser });
  }
}
