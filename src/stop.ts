/** Why a run can't go ahead, for the dev to read. */
export type Stop = { stop: string };

export const isStop = <T extends object>(x: T | Stop): x is Stop => "stop" in x;
