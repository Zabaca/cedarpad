// Where the package's own folders are, defined once for the code that reads component source
// (`components.ts`) and the code that bundles it (`command-bundle.ts`). No trailing slash.

import { fileURLToPath } from 'node:url';

export const PACKAGE_DIR = fileURLToPath(new URL('..', import.meta.url)).replace(/\/$/, '');
export const SRC_DIR = `${PACKAGE_DIR}/src`;
/** The workspace shared library, the `@shared` alias (ADR-0014). */
export const SHARED_COMPONENTS_DIR = `${PACKAGE_DIR}/shared/components`;
/** The platform tier: the image-baked seed library (ADR-0014). */
export const PLATFORM_COMPONENTS_DIR = `${SRC_DIR}/canvas-components`;
