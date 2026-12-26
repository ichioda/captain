// The service registry: the one place a service is wired in.
//
// Adding a captcha means creating src/services/<vendor>/<version>[/<type>]/,
// exporting its Service
// object from that folder's index.ts, and adding one line here. Nothing in
// core, and no other service, changes.
//
// Limits:
//   - the registry is explicit rather than discovered, so a build never
//     depends on directory scanning and an unregistered service cannot be
//     reached by accident

import type { Service } from '../core/contract.js';
import { recaptchaService } from './recaptcha/v2/index.js';
import { recaptchaV3Service } from './recaptcha/v3/index.js';
import { geetestSlideService, geetestV4Service } from './geetest/v4/slider/index.js';
import { cloudflareClearanceService } from './cloudflare/clearance/index.js';

export const services: Service[] = [
  recaptchaService,
  recaptchaV3Service,
  geetestSlideService,
  geetestV4Service,
  cloudflareClearanceService
];

/** The service registered under an id, or undefined. */
export function findService(id: string): Service | undefined {
  return services.find((service) => service.id === id);
}

export { recaptchaService, recaptchaV3Service, geetestSlideService, geetestV4Service, cloudflareClearanceService };
