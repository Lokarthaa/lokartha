import { generatePersona, PERSONA_IDS, type PersonaId } from "@lokartha/shared";

export interface EkycResult {
  name: string;
  nik: string;
}

/** Identity verification. The result is what the national registry would say. */
export interface Ekyc {
  /** The verified identity for `fixtureId`, or null when it is not recognised. */
  verify(input: { fixtureId: string }): Promise<EkycResult | null>;
}

function isPersonaId(value: string): value is PersonaId {
  return (PERSONA_IDS as readonly string[]).includes(value);
}

/**
 * Testnet adapter: each synthetic persona is its own "registry" record. The
 * name is the persona's eKYC name. The NIK is synthetic and derived from the
 * persona index as `3171` + index (2 digits) + `0101900` + index (3 digits),
 * 16 digits in all. It belongs to no real person.
 */
export class FixtureEkyc implements Ekyc {
  async verify(input: { fixtureId: string }): Promise<EkycResult | null> {
    if (!isPersonaId(input.fixtureId)) return null;
    const index = PERSONA_IDS.indexOf(input.fixtureId);
    return {
      name: generatePersona(input.fixtureId).applicant.ekycName,
      nik: `3171${String(index).padStart(2, "0")}0101900${String(index).padStart(3, "0")}`,
    };
  }
}
