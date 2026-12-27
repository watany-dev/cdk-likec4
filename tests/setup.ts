import * as fc from "fast-check";

const numRuns = Number(process.env.FC_RUNS ?? 100);
if (!Number.isSafeInteger(numRuns) || numRuns < 1)
  throw new Error("FC_RUNS must be a positive integer");
const seed = process.env.FC_SEED === undefined ? undefined : Number(process.env.FC_SEED);
if (seed !== undefined && !Number.isSafeInteger(seed))
  throw new Error("FC_SEED must be an integer");
// Stryker のテストランナー（STRYKER_MUTATOR_WORKER がある）では、反例の縮小をせず最初の失敗で止める。
// mutant が死んだかどうかは最初の反例で決まり、縮小は mutant ごとの時間を延ばすだけになる。
const endOnFailure = process.env.STRYKER_MUTATOR_WORKER !== undefined;
fc.configureGlobal({ numRuns, endOnFailure, ...(seed === undefined ? {} : { seed }) });
