import {
  BindingRef,
  type DevProof,
  INVOICE_SAMPLES,
  type SourceKind,
  signDevProof,
} from "@lokartha/shared";
import type { Hex } from "viem";
import { z } from "zod";
import type { ServiceDef, SourcePayload } from "./services";

const MONTH = /^\d{4}-(0[1-9]|1[0-2])$/;

/** Body of `POST /{svc}/api/dev-proof`. */
export const DevProofRequest = z.strictObject({
  applicationRef: BindingRef,
  applicantRef: BindingRef,
  month: z.string().regex(MONTH).optional(),
});
export type DevProofRequest = z.infer<typeof DevProofRequest>;

/** Body of `POST /bank/api/invoice-proof`. */
export const InvoiceProofRequest = z.strictObject({
  applicationRef: BindingRef,
  applicantRef: BindingRef,
  sample: z.enum(INVOICE_SAMPLES),
});

/** Sources whose data endpoint accepts a `month` query. */
export function supportsMonth(kind: SourceKind): boolean {
  return kind === "bank" || kind === "qris";
}

/** Absolute url of the service data endpoint a proof claims to have fetched. */
export function dataUrl(
  baseUrl: string,
  service: ServiceDef,
  month?: string,
): string {
  const endpoint = service.endpoints[0];
  if (!endpoint) {
    throw new Error(`Service ${service.prefix} has no data endpoint`);
  }
  const base = baseUrl.replace(/\/+$/, "");
  const url = `${base}/${service.prefix}${endpoint.path}`;
  return month === undefined ? url : `${url}?month=${month}`;
}

/** Signs `payload` as the response of the service's data endpoint. */
export function signServiceProof(args: {
  service: ServiceDef;
  payload: SourcePayload;
  request: DevProofRequest;
  baseUrl: string;
  timestampS: number;
  privateKey: Hex;
}): Promise<DevProof> {
  const { service, request } = args;
  return signDevProof({
    kind: service.kind,
    url: dataUrl(args.baseUrl, service, request.month),
    payload: args.payload,
    binding: {
      applicationRef: request.applicationRef,
      applicantRef: request.applicantRef,
    },
    timestampS: args.timestampS,
    privateKey: args.privateKey,
  });
}
