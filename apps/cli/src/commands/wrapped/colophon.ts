import { hanNumber, yearName } from './han';

/** 边款: what the carver leaves on the side of the stone. */
export const inscription = (year: number, prompts: number): string =>
  `${yearName(year)}年说了${hanNumber(prompts)}句话`;
