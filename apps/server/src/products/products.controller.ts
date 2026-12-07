import { Controller, Get, Inject, Query } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  IStoreProvider,
  ProductItem,
  STORE_PROVIDER,
} from './interfaces/store-provider.interface';

@Controller('api')
export class ProductsController {
  private readonly defaultTenantId: string;

  constructor(
    @Inject(STORE_PROVIDER)
    private readonly storeProvider: IStoreProvider,
    config: ConfigService,
  ) {
    this.defaultTenantId = config.get<string>('telegram.tenantId');
  }

  /** Public product search. Uses the configured tenant unless ?tenantId= is given. */
  @Get('products')
  async getProducts(
    @Query('tenantId') tenantId?: string,
    @Query('query') query?: string,
    @Query('limit') limit?: string,
  ): Promise<{ products: ProductItem[] }> {
    const parsedLimit = limit ? parseInt(limit, 10) : 10;
    const products = await this.storeProvider.getProductList(
      tenantId || this.defaultTenantId,
      query,
      parsedLimit,
    );
    return { products };
  }
}
