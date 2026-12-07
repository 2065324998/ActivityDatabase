import { createUserService } from './users.js';
import { createActivityService } from './activities.js';
import { createSampleService } from './samples.js';
import { createHealthService } from './health.js';

export function createServices({ db, uploadsRoot }) {
  return {
    users: createUserService({ db }),
    activities: createActivityService({ db, uploadsRoot }),
    samples: createSampleService({ db, uploadsRoot }),
    health: createHealthService({ db }),
  };
}

export { MAX_FILE_BYTES, ALLOWED_FORMATS } from '../constants.js';
