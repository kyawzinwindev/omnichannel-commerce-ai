import { Controller, Get, Inject, NotFoundException, Param, Query } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  IStoreProvider,
  OrderSummaryResult,
  STORE_PROVIDER,
} from '../products/interfaces/store-provider.interface';

@Controller('api')
export class OrdersController {
  private readonly defaultTenantId: string;

  constructor(
    @Inject(STORE_PROVIDER)
    private readonly storeProvider: IStoreProvider,
    config: ConfigService,
  ) {
    this.defaultTenantId = config.get<string>('telegram.tenantId');
  }

  /** Public order lookup by order number. Uses the configured tenant unless ?tenantId= is given. */
  @Get('orders/:orderNumber')
  async getOrder(
    @Param('orderNumber') orderNumber: string,
    @Query('tenantId') tenantId?: string,
  ): Promise<{ order: OrderSummaryResult }> {
    const tenant = tenantId || this.defaultTenantId;
    const order = await this.storeProvider.getOrderSummary(tenant, orderNumber);
    if (!order) {
      throw new NotFoundException(`Order #${orderNumber} not found for tenant ${tenant}`);
    }
    return { order };
  }
}
