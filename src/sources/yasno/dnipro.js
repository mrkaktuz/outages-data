import { createYasnoAdapter } from './adapter.js';

export default createYasnoAdapter({
  id: 'dtek-dnem',
  displayName: 'ДТЕК Дніпровські електромережі',
  region: 'Дніпропетровська область',
  operators: [
    { key: 'dnem', region: 3, dso: 301 },
    // ЦЕК, the other grid operator in Dnipro. Its queues keep the labels the DTEK
    // site gave them: ЦЕК 1.1 -> "1001.1".
    {
      key: 'cek',
      region: 3,
      dso: 303,
      label: (queue) => String(1000 + Number(queue.split('.')[0])) + '.' + queue.split('.')[1],
      name: (queue) => `ЦЕК ${queue}`,
    },
  ],
});
