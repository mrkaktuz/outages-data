import { createYasnoAdapter } from './adapter.js';

export default createYasnoAdapter({
  id: 'dtek-kem',
  displayName: 'ДТЕК Київські електромережі',
  region: 'місто Київ',
  operators: [{ key: 'kem', region: 25, dso: 902 }],
});
