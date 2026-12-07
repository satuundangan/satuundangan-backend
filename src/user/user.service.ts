import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { User } from './user.entity';
import { UpdateUserDto } from './dto/update-user.dto';
import * as bcrypt from 'bcrypt';

@Injectable()
export class UserService {
  constructor(
    @InjectRepository(User)
    private readonly userRepo: Repository<User>,
  ) {}

  async findById(userId: number): Promise<User & { hasPassword?: boolean }> {
    const user = await this.userRepo.findOne({
      where: { id: userId },
      select: [
        'id',
        'name',
        'email',
        'emailVerifiedAt',
        'provider',
        'password',
        'isAdmin',
        'avatar',
        'isApproved',
        'aiCredits',
        'totpEnabled',
        'hasWeddingPlannerAccess',
        'instagramHandle',
      ],
    });
    if (!user) {
      throw new NotFoundException('User not found');
    }
    const { password, ...safeUser } = user;
    return {
      ...safeUser,
      hasPassword: Boolean(password),
    } as User & { hasPassword: boolean };
  }

  async update(
    userId: number,
    dto: UpdateUserDto,
  ): Promise<User & { hasPassword?: boolean }> {
    const user = await this.userRepo.findOne({ where: { id: userId } });
    if (!user) {
      throw new NotFoundException('User not found');
    }

    const { currentPassword, password, ...rest } = dto;
    const updates: Partial<User> = { ...rest };

    if (password) {
      if (user.password) {
        if (!currentPassword) {
          throw new BadRequestException('Masukkan kata sandi lama Anda.');
        }
        const matches = await bcrypt.compare(currentPassword, user.password);
        if (!matches) {
          throw new BadRequestException('Kata sandi lama tidak sesuai.');
        }
      }
      updates.password = await bcrypt.hash(password, 10);
    }

    Object.assign(user, updates);
    await this.userRepo.save(user);
    return this.findById(userId);
  }
}
