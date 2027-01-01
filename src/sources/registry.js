/**
 * Registry of all configured sources. To add a region, create an adapter and
 * list it here — the pipeline picks it up automatically.
 */

import dtekKrem from './dtek/dtek-krem.js';
import dtekKem from './dtek/dtek-kem.js';
import dtekDnem from './dtek/dtek-dnem.js';
import dtekOem from './dtek/dtek-oem.js';
import yasnoKyiv from './yasno/kyiv.js';
import yasnoDnipro from './yasno/dnipro.js';
import ztoe from './ztoe/ztoe.js';
import mykolaiv from './mykolaiv/mykolaiv.js';
import cherkasy from './cherkasy/cherkasy.js';
import lviv from './lviv/lviv.js';
import ivanoFrankivsk from './ivano-frankivsk/ivano-frankivsk.js';
import rivne from './rivne/rivne.js';

/** @type {import('../core/schema.js').SourceAdapter[]} */
export const sources = [
  dtekKrem, dtekKem, dtekDnem, dtekOem, yasnoKyiv, yasnoDnipro,
  ztoe, mykolaiv, cherkasy, lviv, ivanoFrankivsk, rivne,
];

export function getSource(id) {
  return sources.find((source) => source.id === id);
}
