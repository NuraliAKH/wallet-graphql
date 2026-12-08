import 'dotenv/config';
import { Logger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module.js';

interface HealthResponse {
  status: (code: number) => HealthResponse;
  json: (body: { status: string }) => void;
}

async function bootstrap() {
  const app = await NestFactory.create(AppModule);
  app.enableShutdownHooks();

  app.getHttpAdapter().get('/health', (_req: unknown, res: HealthResponse) => {
    res.status(200).json({ status: 'ok' });
  });

  await app.listen(process.env.PORT ?? 3000, '0.0.0.0');
  Logger.log(`Application is running on: ${await app.getUrl()}`, 'Bootstrap');
}

await bootstrap();
