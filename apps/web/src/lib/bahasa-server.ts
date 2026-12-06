import { cookies } from "next/headers";
import {
  type Bahasa,
  bacaBahasa,
  KUNCI_BAHASA,
  type Penerjemah,
  penerjemah,
} from "./bahasa";

/** The language the visitor chose, read from the cookie on the server. */
export async function bahasaServer(): Promise<Bahasa> {
  return bacaBahasa((await cookies()).get(KUNCI_BAHASA)?.value);
}

/** `t(id, en)` or `t({ id, en })` for server components and metadata. */
export async function teksServer(): Promise<Penerjemah> {
  return penerjemah(await bahasaServer());
}

/** A page's tab title in the visitor's language. */
export async function judulHalaman(
  id: string,
  en: string,
): Promise<{ title: string }> {
  const t = await teksServer();
  return { title: `${t(id, en)} · Lokartha` };
}
