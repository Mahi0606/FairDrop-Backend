import { IsInt, IsUUID, Max, Min } from 'class-validator';

export class CreateHoldDto {
  @IsUUID()
  ticketTypeId: string;

  @IsInt()
  @Min(1)
  @Max(5)
  quantity: number;
}