import { createYasnoAdapter } from './adapter.js';

export default createYasnoAdapter({
  id: 'yasno-kyiv',
  displayName: 'YASNO Київ',
  region: 'місто Київ',
  sameAs: 'dtek-kem',
  operators: [{ key: 'kem', region: 25, dso: 902 }],
});
