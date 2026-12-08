import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module';
import { SwaggerModule, DocumentBuilder } from '@nestjs/swagger';
import { ValidationPipe } from '@nestjs/common';
import { json, urlencoded, static as expressStatic } from 'express';
import { join } from 'path';
import helmet from 'helmet';

async function bootstrap() {
  const app = await NestFactory.create(AppModule);

  // Trust proxy headers from Cloudflare & Docker reverse proxy
  const expressApp = app.getHttpAdapter().getInstance();
  expressApp.set('trust proxy', 1);

  // Security headers via Helmet (hide X-Powered-By, XSS protection, anti-MIME sniffing)
  app.use(
    helmet({
      crossOriginResourcePolicy: { policy: 'cross-origin' },
      contentSecurityPolicy: false,
    }),
  );

  app.use(json({ limit: '10mb' }));
  app.use(urlencoded({ extended: true, limit: '10mb' }));

  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      transform: true,
      forbidNonWhitelisted: false,
    }),
  );

  app.enableCors({
    origin: [
      'https://satuundangan.id',
      'https://www.satuundangan.id',
      'https://api.satuundangan.id',
      /^https:\/\/[a-z0-9-]+\.satuundangan\.id$/,
      'http://localhost:5173', // untuk development
      'http://127.0.0.1:5173', // untuk development IPv4
      'http://[::1]:5173', // untuk development IPv6
      'http://localhost:5174', // untuk testing API langsung
      /^http:\/\/[a-z0-9-]+\.localhost:5173$/, // untuk testing custom subdomain lokal
    ],
    methods: 'GET,HEAD,PUT,PATCH,POST,DELETE,OPTIONS',
    allowedHeaders: ['Content-Type', 'Authorization'],
    credentials: true,
    optionsSuccessStatus: 204,
  });

  // Swagger docs — hanya aktif di dev/local, dimatikan di production untuk mencegah reconnaissance
  if (process.env.NODE_ENV !== 'production') {
    const config = new DocumentBuilder()
      .setTitle('Undangan Online API')
      .setDescription('API dokumentasi untuk sistem undangan online ✨')
      .setVersion('1.0')
      .addBearerAuth() // Untuk JWT Authorization
      .build();

    const document = SwaggerModule.createDocument(app, config);
    SwaggerModule.setup('api-docs', app, document);
  }

  // Serve local uploads when R2 is not configured (dev fallback)
  app.use('/uploads', expressStatic(join(process.cwd(), 'uploads')));

  await app.listen(process.env.PORT ?? 3000, '0.0.0.0');
}
bootstrap();
