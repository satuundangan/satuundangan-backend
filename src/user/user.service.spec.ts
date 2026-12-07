import { Test, TestingModule } from '@nestjs/testing';
import { BadRequestException } from '@nestjs/common';
import { UserService } from './user.service';
import { getRepositoryToken } from '@nestjs/typeorm';
import { User } from './user.entity';
import * as bcrypt from 'bcrypt';

describe('UserService', () => {
  let service: UserService;

  const mockUserRepo = {
    findOne: jest.fn(),
    save: jest.fn(),
  };

  beforeEach(async () => {
    jest.clearAllMocks();
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        UserService,
        {
          provide: getRepositoryToken(User),
          useValue: mockUserRepo,
        },
      ],
    }).compile();

    service = module.get<UserService>(UserService);
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });

  it('findById omits password hash and exposes hasPassword flag', async () => {
    mockUserRepo.findOne.mockResolvedValue({
      id: 1,
      name: 'Raka',
      email: 'raka@example.com',
      password: 'hashed-password',
      provider: 'local',
    });

    const profile = await service.findById(1);
    expect((profile as any).password).toBeUndefined();
    expect(profile.hasPassword).toBe(true);
    expect(profile.name).toBe('Raka');
  });

  it('update rejects password change when currentPassword is missing for local user', async () => {
    const existingHash = await bcrypt.hash('secret123', 10);
    mockUserRepo.findOne.mockResolvedValue({
      id: 1,
      name: 'Raka',
      password: existingHash,
      provider: 'local',
    });

    await expect(
      service.update(1, { password: 'newpassword123' }),
    ).rejects.toThrow(BadRequestException);
    expect(mockUserRepo.save).not.toHaveBeenCalled();
  });

  it('update rejects password change when currentPassword does not match', async () => {
    const existingHash = await bcrypt.hash('secret123', 10);
    mockUserRepo.findOne.mockResolvedValue({
      id: 1,
      name: 'Raka',
      password: existingHash,
      provider: 'local',
    });

    await expect(
      service.update(1, {
        currentPassword: 'wrong-password',
        password: 'newpassword123',
      }),
    ).rejects.toThrow('Kata sandi lama tidak sesuai.');
    expect(mockUserRepo.save).not.toHaveBeenCalled();
  });

  it('update hashes new password when currentPassword matches and returns safe profile', async () => {
    const existingHash = await bcrypt.hash('secret123', 10);
    const savedUser = {
      id: 1,
      name: 'Raka',
      email: 'raka@example.com',
      password: existingHash,
      provider: 'local',
    };
    mockUserRepo.findOne
      .mockResolvedValueOnce(savedUser)
      .mockResolvedValueOnce(savedUser);
    mockUserRepo.save.mockResolvedValue(savedUser);

    const updated = await service.update(1, {
      currentPassword: 'secret123',
      password: 'newpassword123',
    });

    expect(mockUserRepo.save).toHaveBeenCalled();
    expect(await bcrypt.compare('newpassword123', savedUser.password)).toBe(true);
    expect((updated as any).password).toBeUndefined();
    expect(updated.hasPassword).toBe(true);
  });

  it('update allows Google user without existing password to set an initial password', async () => {
    const savedUser: any = {
      id: 2,
      name: 'Nadya',
      email: 'nadya@example.com',
      password: null,
      provider: 'google',
    };
    mockUserRepo.findOne
      .mockResolvedValueOnce(savedUser)
      .mockResolvedValueOnce(savedUser);
    mockUserRepo.save.mockResolvedValue(savedUser);

    const updated = await service.update(2, { password: 'initialPassword123' });

    expect(mockUserRepo.save).toHaveBeenCalled();
    expect(await bcrypt.compare('initialPassword123', savedUser.password)).toBe(true);
    expect(updated.hasPassword).toBe(true);
  });
});
