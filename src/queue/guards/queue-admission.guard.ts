import {
  CanActivate,
  ExecutionContext,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { Request } from 'express';
import { QueueService } from '../queue.service';

interface AuthenticatedRequest extends Request {
  user: {
    id: string;
    email: string;
    role: string;
  };
  queueAdmission?: Awaited<ReturnType<QueueService['verifyAdmissionToken']>>;
}

@Injectable()
export class QueueAdmissionGuard implements CanActivate {
  constructor(private readonly queueService: QueueService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<AuthenticatedRequest>();

    const token = request.headers['x-queue-admission-token'];
    const eventIdParam = request.params.eventId;
    const eventId = typeof eventIdParam === 'string' ? eventIdParam : undefined;
    const userId = request.user?.id;

    if (typeof token !== 'string' || !token || !userId || !eventId) {
      throw new UnauthorizedException('Queue admission token is required');
    }

    const queueEntry = await this.queueService.verifyAdmissionToken(
      token,
      userId,
      eventId,
    );

    request.queueAdmission = queueEntry;

    return true;
  }
}
