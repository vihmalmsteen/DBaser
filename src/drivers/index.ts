import type { DriverFactory } from '../core/types';
import { databricksFactory } from './databricks';
import { duckdbFactory, filesFactory } from './duckdb';
import { mssqlFactory } from './mssql';
import { mongoFactory } from './mongo';
import { mysqlFactory } from './mysql';
import { postgresFactory } from './postgres';
import { redisFactory } from './redis';
import { sqliteFactory } from './sqlite';

export const builtinFactories: DriverFactory[] = [
  postgresFactory,
  mysqlFactory,
  mssqlFactory,
  redisFactory,
  mongoFactory,
  databricksFactory,
  filesFactory,
  duckdbFactory,
  sqliteFactory,
];
