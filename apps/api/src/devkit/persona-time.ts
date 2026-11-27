import {
  addDays,
  daysBetween,
  generatePersona,
  PERSONA_APPLICATION_DATE,
  type PersonaData,
  type PersonaId,
} from "@lokartha/shared";

/** Which persona's data a borrower brings, and which variation of it (another seed is another bank account). */
export interface PersonaChoice {
  id: PersonaId;
  seed: number;
}

/**
 * The persona's evidence as if the application were made on `date`: every
 * date in it moves by the days between the personas' own application date and
 * `date`, so the evidence ends the day before the application as it always
 * does, whatever day the simulated clock is on. On the personas' own date the
 * data is untouched.
 */
export function personaOn(choice: PersonaChoice, date: string): PersonaData {
  const persona = generatePersona(choice.id, choice.seed);
  const days = daysBetween(PERSONA_APPLICATION_DATE, date);
  if (days === 0) return persona;
  if (persona.payroll) {
    throw new Error(`${choice.id} has payroll slips, which are not moved`);
  }
  const move = (day: string): string => addDays(day, days);
  const { statement, qris } = persona;
  return {
    ...persona,
    statement: {
      ...statement,
      ...(statement.accountOpenedAt === undefined
        ? {}
        : { accountOpenedAt: move(statement.accountOpenedAt) }),
      periodStart: move(statement.periodStart),
      periodEnd: move(statement.periodEnd),
      transactions: statement.transactions.map((tx) => ({
        ...tx,
        date: move(tx.date),
      })),
    },
    ...(qris
      ? {
          qris: {
            ...qris,
            settlements: qris.settlements.map((row) => ({
              ...row,
              date: move(row.date),
            })),
          },
        }
      : {}),
    applicant: { ...persona.applicant, applicationDate: date },
  };
}
