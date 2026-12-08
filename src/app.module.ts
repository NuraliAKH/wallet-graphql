import { ApolloServerPluginLandingPageLocalDefault } from '@apollo/server/plugin/landingPage/default';
import { ApolloDriver, ApolloDriverConfig } from '@nestjs/apollo';
import { Module } from '@nestjs/common';
import { GraphQLModule } from '@nestjs/graphql';
import { PrismaModule } from './prisma/prisma.module.js';
import {
  WalletGraphQLContext,
  WalletLoadersFactory,
} from './wallet/wallet.loaders.js';
import { WalletModule } from './wallet/wallet.module.js';

@Module({
  imports: [
    PrismaModule,
    WalletModule,
    GraphQLModule.forRootAsync<ApolloDriverConfig>({
      driver: ApolloDriver,
      imports: [WalletModule],
      inject: [WalletLoadersFactory],
      useFactory: (
        loadersFactory: WalletLoadersFactory,
      ): ApolloDriverConfig => ({
        autoSchemaFile: true,
        playground: false,
        plugins: [ApolloServerPluginLandingPageLocalDefault()],
        context: (): WalletGraphQLContext => ({
          loaders: loadersFactory.createLoaders(),
        }),
      }),
    }),
  ],
})
export class AppModule {}
