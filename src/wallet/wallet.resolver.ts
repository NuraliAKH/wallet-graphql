import 'reflect-metadata';
import { Inject } from '@nestjs/common';
import {
  Args,
  Context,
  Int,
  Mutation,
  Parent,
  Query,
  ResolveField,
  Resolver,
} from '@nestjs/graphql';
import type { WalletGraphQLContext } from './wallet.loaders.js';
import { WalletService } from './wallet.service.js';
import {
  AccountModel,
  MonthlyStatModel,
  TransactionModel,
  UserModel,
} from './wallet.types.js';

@Resolver()
export class WalletResolver {
  constructor(
    @Inject(WalletService) private readonly walletService: WalletService,
  ) {}

  @Query(() => UserModel, { nullable: true })
  user(
    @Args('name', { type: () => String }) name: string,
  ): Promise<UserModel | null> {
    return this.walletService.findUserByName(name);
  }

  @Mutation(() => TransactionModel)
  deposit(
    @Args('accountId', { type: () => Int }) accountId: number,
    @Args('amount', { type: () => String }) amount: string,
    @Args('idempotencyKey', { type: () => String }) idempotencyKey: string,
  ): Promise<TransactionModel> {
    return this.walletService.deposit(accountId, amount, idempotencyKey);
  }

  @Mutation(() => TransactionModel)
  withdraw(
    @Args('accountId', { type: () => Int }) accountId: number,
    @Args('amount', { type: () => String }) amount: string,
    @Args('idempotencyKey', { type: () => String }) idempotencyKey: string,
  ): Promise<TransactionModel> {
    return this.walletService.withdraw(accountId, amount, idempotencyKey);
  }

  @Mutation(() => TransactionModel)
  transfer(
    @Args('fromAccountId', { type: () => Int }) fromAccountId: number,
    @Args('toAccountId', { type: () => Int }) toAccountId: number,
    @Args('amount', { type: () => String }) amount: string,
    @Args('idempotencyKey', { type: () => String }) idempotencyKey: string,
  ): Promise<TransactionModel> {
    return this.walletService.transfer(
      fromAccountId,
      toAccountId,
      amount,
      idempotencyKey,
    );
  }
}

const walletResolverArgTypes: ReadonlyArray<[string, unknown[]]> = [
  ['user', [String]],
  ['deposit', [Number, String, String]],
  ['withdraw', [Number, String, String]],
  ['transfer', [Number, Number, String, String]],
];
for (const [methodName, paramTypes] of walletResolverArgTypes) {
  if (
    !Reflect.hasMetadata(
      'design:paramtypes',
      WalletResolver.prototype,
      methodName,
    )
  ) {
    Reflect.defineMetadata(
      'design:paramtypes',
      paramTypes,
      WalletResolver.prototype,
      methodName,
    );
  }
}

@Resolver(() => UserModel)
export class UserResolver {
  @ResolveField(() => [AccountModel])
  accounts(
    @Parent() user: UserModel,
    @Context() ctx: WalletGraphQLContext,
  ): Promise<AccountModel[]> {
    return ctx.loaders.accountsByUserId.load(user.id);
  }

  @ResolveField(() => [MonthlyStatModel])
  monthlyStats(
    @Parent() user: UserModel,
    @Context() ctx: WalletGraphQLContext,
  ): Promise<MonthlyStatModel[]> {
    return ctx.loaders.monthlyStatsByUserId.load(user.id);
  }
}

@Resolver(() => AccountModel)
export class AccountResolver {
  @ResolveField(() => String)
  async balance(
    @Parent() account: AccountModel,
    @Context() ctx: WalletGraphQLContext,
  ): Promise<string> {
    const balances = await ctx.loaders.accountBalancesByAccountId.load(
      account.id,
    );
    return balances.balance;
  }

  @ResolveField(() => String)
  async available(
    @Parent() account: AccountModel,
    @Context() ctx: WalletGraphQLContext,
  ): Promise<string> {
    const balances = await ctx.loaders.accountBalancesByAccountId.load(
      account.id,
    );
    return balances.available;
  }

  @ResolveField(() => [TransactionModel])
  transactions(
    @Parent() account: AccountModel,
    @Context() ctx: WalletGraphQLContext,
  ): Promise<TransactionModel[]> {
    return ctx.loaders.transactionsByAccountId.load(account.id);
  }
}
