import { getSorsIdl, SORS_PROGRAM_ID } from "@sors/sdk";

export const idlErrors = getSorsIdl().errors ?? [];
export const slippageError = idlErrors.find(({ name }) => name === "SlippageExceeded")!;

export function anchorErrorLogs(code: number, name: string, message: string) {
  return [
    `Program ${SORS_PROGRAM_ID} invoke [1]`,
    `Program log: AnchorError occurred. Error Code: ${name}. Error Number: ${code}. Error Message: ${message}.`,
    `Program ${SORS_PROGRAM_ID} failed: custom program error: 0x${code.toString(16)}`,
  ];
}
