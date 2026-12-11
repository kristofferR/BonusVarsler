/**
 * Icon data URIs (PNG files converted to base64 at build time)
 */

import { SERVICE_ORDER } from "../../config/services.js";

// Logo icons (64px for 2x retina, displayed at 32px)
import LOGO_ICON_URL from "../../../icons/icon-64.png";
import LOGO_ICON_REMEMBER_URL from "../../../icons/icon-64-remember.png";
import LOGO_ICON_SAS_URL from "../../../icons/icon-64-sas.png";
import LOGO_ICON_DNB_URL from "../../../icons/icon-64-dnb.png";
import LOGO_ICON_OBOS_URL from "../../../icons/icon-64-obos.png";
import LOGO_ICON_NAF_URL from "../../../icons/icon-64-naf.png";
import LOGO_ICON_LOFAVOR_URL from "../../../icons/icon-64-lofavor.png";
import LOGO_ICON_LOGBUY_URL from "../../../icons/icon-64-logbuy.png";
import LOGO_ICON_SPAREBORSEN_URL from "../../../icons/icon-64-spareborsen.png";
import LOGO_ICON_OPRA_URL from "../../../icons/icon-64-opra.png";
import LOGO_ICON_SPENN_URL from "../../../icons/icon-64-spenn.png";

export { LOGO_ICON_URL, LOGO_ICON_REMEMBER_URL, LOGO_ICON_SAS_URL, LOGO_ICON_DNB_URL, LOGO_ICON_OBOS_URL, LOGO_ICON_NAF_URL, LOGO_ICON_LOFAVOR_URL, LOGO_ICON_LOGBUY_URL, LOGO_ICON_SPAREBORSEN_URL, LOGO_ICON_OPRA_URL, LOGO_ICON_SPENN_URL };

// Service ID type derived from SERVICE_ORDER
export type ServiceId = (typeof SERVICE_ORDER)[number];

// Typed mapping of service IDs to logo icons
const SERVICE_LOGO_ICONS: Readonly<Partial<Record<ServiceId, string>>> = {
  trumf: LOGO_ICON_URL,
  sas: LOGO_ICON_SAS_URL,
  remember: LOGO_ICON_REMEMBER_URL,
  dnb: LOGO_ICON_DNB_URL,
  obos: LOGO_ICON_OBOS_URL,
  naf: LOGO_ICON_NAF_URL,
  lofavor: LOGO_ICON_LOFAVOR_URL,
  logbuy: LOGO_ICON_LOGBUY_URL,
  spareborsen: LOGO_ICON_SPAREBORSEN_URL,
  opra: LOGO_ICON_OPRA_URL,
  spenn: LOGO_ICON_SPENN_URL,
} as const;

// Settings gear icon (pre-encoded SVG data URI)
export const SETTINGS_ICON_URI =
  "data:image/svg+xml,%3Csvg%20xmlns%3D%22http%3A%2F%2Fwww.w3.org%2F2000%2Fsvg%22%20viewBox%3D%220%200%2024%2024%22%20fill%3D%22none%22%20stroke%3D%22currentColor%22%20stroke-width%3D%222%22%20stroke-linecap%3D%22round%22%20stroke-linejoin%3D%22round%22%3E%3Ccircle%20cx%3D%2212%22%20cy%3D%2212%22%20r%3D%223%22%2F%3E%3Cpath%20d%3D%22M19.4%2015a1.65%201.65%200%200%200%20.33%201.82l.06.06a2%202%200%200%201%200%202.83%202%202%200%200%201-2.83%200l-.06-.06a1.65%201.65%200%200%200-1.82-.33%201.65%201.65%200%200%200-1%201.51V21a2%202%200%200%201-2%202%202%202%200%200%201-2-2v-.09A1.65%201.65%200%200%200%209%2019.4a1.65%201.65%200%200%200-1.82.33l-.06.06a2%202%200%200%201-2.83%200%202%202%200%200%201%200-2.83l.06-.06a1.65%201.65%200%200%200%20.33-1.82%201.65%201.65%200%200%200-1.51-1H3a2%202%200%200%201-2-2%202%202%200%200%201%202-2h.09A1.65%201.65%200%200%200%204.6%209a1.65%201.65%200%200%200-.33-1.82l-.06-.06a2%202%200%200%201%200-2.83%202%202%200%200%201%202.83%200l.06.06a1.65%201.65%200%200%200%201.82.33H9a1.65%201.65%200%200%200%201-1.51V3a2%202%200%200%201%202-2%202%202%200%200%201%202%202v.09a1.65%201.65%200%200%200%201%201.51%201.65%201.65%200%200%200%201.82-.33l.06-.06a2%202%200%200%201%202.83%200%202%202%200%200%201%200%202.83l-.06.06a1.65%201.65%200%200%200-.33%201.82V9a1.65%201.65%200%200%200%201.51%201H21a2%202%200%200%201%202%202%202%202%200%200%201-2%202h-.09a1.65%201.65%200%200%200-1.51%201z%22%2F%3E%3C%2Fsvg%3E";

/**
 * Get logo icon URL for a service
 * Accepts ServiceId for type-safe calls or string for dynamic service IDs
 */
export function getLogoIconForService(service: ServiceId | string): string {
  return SERVICE_LOGO_ICONS[service as ServiceId] ?? LOGO_ICON_URL;
}
