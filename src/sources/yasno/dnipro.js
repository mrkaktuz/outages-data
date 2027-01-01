import { createYasnoAdapter } from './adapter.js';

export default createYasnoAdapter({
  id: 'yasno-dnipro',
  displayName: 'YASNO Дніпро',
  region: 'Дніпропетровська область',
  sameAs: 'dtek-dnem',
  operators: [
    { key: 'dnem', region: 3, dso: 301 },
    // ЦЕК, the other grid operator in Dnipro. Its queues are labelled as on the
    // DTEK site: ЦЕК 1.1 -> "1001.1".
    {
      key: 'cek',
      region: 3,
      dso: 303,
      label: (queue) => String(1000 + Number(queue.split('.')[0])) + '.' + queue.split('.')[1],
      name: (queue) => `ЦЕК ${queue}`,
    },
  ],
});
