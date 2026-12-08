import { Module } from '@nestjs/common';
import { WalletLoadersFactory } from './wallet.loaders.js';
import {
  AccountResolver,
  UserResolver,
  WalletResolver,
} from './wallet.resolver.js';
import { WalletService } from './wallet.service.js';

@Module({
  providers: [
    WalletService,
    WalletLoadersFactory,
    WalletResolver,
    UserResolver,
    AccountResolver,
  ],
  exports: [WalletLoadersFactory, WalletService],
})
export class WalletModule {}
