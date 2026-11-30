(function (root) {
  'use strict';
  const model = typeof module !== 'undefined' && module.exports ? module.exports : root.PkaWalker;
  const WALKABLE_MASK = 0x6;
  model.canStand = flags => Number.isInteger(flags) && flags >= 0 && flags <= 255
    && (flags & 1) !== 0 && (flags & WALKABLE_MASK) === 0;
  model.canRoute = model.canStand;
  model.tileIssue = flags => !(flags & 1) ? 'Waypoint fora da área conhecida do mapa.'
    : model.canStand(flags) ? '' : 'Tile bloqueado no mapa.';
})(typeof window === 'undefined' ? globalThis : window);
