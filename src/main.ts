import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module';

async function bootstrap() {
  const app = await NestFactory.create(AppModule);

  const port = process.env.PORT ?? 5001;

  await app.listen(port);

  console.log(`FairDrop API running at http://localhost:${port}`);
}

void bootstrap();
