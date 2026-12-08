import {
  Field,
  GraphQLISODateTime,
  Int,
  ObjectType,
  registerEnumType,
} from '@nestjs/graphql';
import { TransactionStatus } from '../generated/prisma/enums.js';

registerEnumType(TransactionStatus, {
  name: 'TransactionStatus',
});

@ObjectType('Transaction')
export class TransactionModel {
  @Field(() => Int)
  id!: number;

  @Field(() => String)
  amount!: string;

  @Field(() => TransactionStatus)
  status!: TransactionStatus;

  @Field(() => GraphQLISODateTime)
  createdAt!: Date;

  @Field(() => Int, { nullable: true })
  parentId!: number | null;

  @Field(() => Int, { nullable: true })
  counterpartyAccountId!: number | null;
}

@ObjectType('Account')
export class AccountModel {
  @Field(() => Int)
  id!: number;

  @Field(() => String)
  currency!: string;

  userId?: number;
}

@ObjectType('MonthlyStat')
export class MonthlyStatModel {
  @Field(() => String)
  month!: string;

  @Field(() => String)
  currency!: string;

  @Field(() => String)
  income!: string;

  @Field(() => String)
  expense!: string;

  @Field(() => Int)
  count!: number;
}

@ObjectType('User')
export class UserModel {
  @Field(() => Int)
  id!: number;

  @Field(() => String)
  name!: string;
}
