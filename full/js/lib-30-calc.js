/* =====================================================================
   lib-30-calc.js — bridge from the app's existing state to Smogon's
   damage calculator.

   Deliberately built around the state model that was already here: a
   Pokemon's set keeps EVs/IVs as the same free-text strings the team panel
   edits, and battle HP stays a percentage string on snapshot.active. Damage
   is computed in HP points and written back as a percentage, so the log
   format, the export format, flipSides() and every existing UI surface keep
   working untouched.

   The calculator's own mechanics modules already implement every ability and
   item interaction that changes a damage number (champions.js alone is 1154
   lines). None of that is reimplemented here — this file only fills in the
   Pokemon / Move / Field objects and reads the rolls back out.
   ===================================================================== */

const Calc = (function () {

  const WEATHER_MAP = {
    sunnyday:'Sun', desolateland:'Harsh Sunshine',
    raindance:'Rain', primordialsea:'Heavy Rain',
    sandstorm:'Sand', hail:'Hail', snow:'Snow', snowscape:'Snow',
    deltastream:'Strong Winds',
  };
  const TERRAIN_MAP = {
    electricterrain:'Electric', grassyterrain:'Grassy',
    psychicterrain:'Psychic', mistyterrain:'Misty',
  };
  function mapWeather(n) { return WEATHER_MAP[toID(stripEffectPrefix(n))] || null; }
  function mapTerrain(n) { return TERRAIN_MAP[toID(stripEffectPrefix(n))] || null; }

  /* Champions is generation 0: level is pinned to 50, IVs are ignored, and
     the stat points are used verbatim. calc.Pokemon handles all of that. */
  function levelFor(p) {
    if (state.gen === 0) return 50;
    const n = parseInt(p.level, 10);
    return n || 50;
  }

  function buildPokemon(slot, snap, opts) {
    opts = opts || {};
    const p = state.pokemon[slot];
    if (!p || !p.name) return null;
    const ms = (snap && snap.active[slot]) || {};
    const speciesName = ms.species || p.name;   // after a mega the species really changed

    // Canonicalise whatever casing/spacing the ability arrived in (typed by
    // hand, or pasted). The calculator's own Cloud Nine / Air Lock handling
    // (mechanics/util.js checkAirLock) matches by exact string against
    // 'Cloud Nine' / 'Air Lock', so 'cloud nine' silently never matched.
    const rawAbility = ms.ability || p.ability || undefined;
    const ability = rawAbility ? ((Dex.ability(rawAbility) || {}).name || rawAbility) : undefined;

    const options = {
      level: levelFor(p),
      ability,
      item: ms.itemUsed ? undefined : (ms.item || p.item || undefined),
      nature: p.nature || undefined,
      evs: parseStatSpread(p.evs) || {},
      ivs: fillIvs(parseStatSpread(p.ivs)) || {},
      boosts: ms.boosts || {},
      status: ms.status || '',
      gender: p.gender || undefined,
      teraType: ms.terast ? (p.tera || undefined) : undefined,
      isDynamaxed: !!ms.dynamax,
      alliesFainted: alliesFainted(slot, snap),
      moves: (p.moves || []).filter(Boolean),
    };

    /* Slow Start (Regigigas, Regulation M-D) only halves Attack in the
       calculator when abilityOn is set. Its five-turn window is tracked by the
       automation layer as a 'Slow Start' field effect tagged with the slot
       (lib-31-autorules.js onSwitchIn), so the field list shows the countdown
       and it expires through the normal turn inheritance. */
    if (snap && toID(ability) === 'slowstart' &&
        (snap.fieldEffects || []).some(f => toID(f.name) === 'slowstart' && f.slot === slot)) {
      options.abilityOn = true;
    }

    /* Unburden doubles Speed once its item is gone; the calculator only
       applies it with abilityOn, and the snapshot knows the item was used. */
    if (toID(ability) === 'unburden' && ms.itemUsed) options.abilityOn = true;

    let mon;
    try { mon = new calc.Pokemon(Dex.gen, speciesName, options); }
    catch (e) { return null; }

    /* Protosynthesis / Quark Drive that the automation already switched on
       (ms.paradox: sun, Electric Terrain or Booster Energy on entry). Left at
       the calculator's 'auto', a boost that came from a Booster Energy that
       has since been used up would read as off; naming the boosted stat keeps
       it on, as it is in the game. */
    if (ms.paradox && /^(protosynthesis|quarkdrive)$/.test(toID(ability)) && calc.getQPBoostedStat) {
      mon.boostedStat = 'auto';
      try { mon.boostedStat = calc.getQPBoostedStat(mon, Dex.gen); } catch (e) { mon.boostedStat = undefined; }
    }

    if (snap) {
      const pct = hpPctOf(snap, slot);
      mon.originalCurHP = Math.max(0, Math.round(mon.rawStats.hp * (pct / 100)));
    }
    return mon;
  }

  function alliesFainted(slot, snap) {
    if (!snap || !snap.active) return 0;
    const mine = SLOTS_SELF.includes(slot) ? SLOTS_SELF : SLOTS_OPP;
    return mine.filter(s => s !== slot && snap.active[s] &&
      String(snap.active[s].hp).indexOf('0%') === 0).length;
  }

  function maxHP(slot) {
    const mon = buildPokemon(slot, null);
    return mon ? mon.rawStats.hp : 100;
  }

  /* The existing field-effect list ({name, turns}) drives the calculator's
     Field. Entries whose name matches a weather or terrain set that; the rest
     map onto side flags, using the attacker's side to decide which side of
     the Field they land on.

     Setting f.terrain is the whole of our terrain job. Everything the terrain
     then does to a damage number lives in the calculator's own mechanics: the
     1.3x on the matching type, Grassy Terrain halving Earthquake and Bulldoze,
     Misty halving Dragon, Expanding Force / Rising Voltage / Terrain Pulse /
     Psyblade / Misty Explosion, the Psychic Terrain priority block, Grass Pelt,
     and the four terrain seeds (mechanics/util.js checkSeedBoost).

     Do NOT also record those as stat stages on snapshot.active -- calc.Pokemon
     copies the boosts object it is given (Pokemon.withDefault builds a fresh
     one), so the calculator applies the seed to its own copy on every call and
     a state-side duplicate would be counted twice. NOTES.md §7 is the general
     rule; the seeds are the case where it is easiest to get wrong. */
  function buildField(attackerSlot, defenderSlot, snap) {
    const f = new calc.Field({ gameType: state.fieldSize > 1 ? 'Doubles' : 'Singles' });
    const atkSide = sideOf(attackerSlot);

    ((snap && snap.fieldEffects) || []).forEach(e => {
      const id = toID(stripEffectPrefix(e.name));
      const w = mapWeather(e.name), t = mapTerrain(e.name);
      if (w) { f.weather = w; return; }
      if (t) { f.terrain = t; return; }
      if (id === 'magicroom')  { f.isMagicRoom = true; return; }
      if (id === 'wonderroom') { f.isWonderRoom = true; return; }
      if (id === 'gravity')    { f.isGravity = true; return; }
      if (id === 'trickroom')  { return; }   // affects order, not damage

      const target = (e.side === atkSide) ? f.attackerSide
                   : (e.side ? f.defenderSide : null);
      const both = [f.attackerSide, f.defenderSide];
      const apply = (fn) => { if (target) fn(target); else both.forEach(fn); };
      switch (id) {
        case 'reflect':      apply(s => s.isReflect = true); break;
        case 'lightscreen':  apply(s => s.isLightScreen = true); break;
        case 'auroraveil':   apply(s => s.isAuroraVeil = true); break;
        case 'tailwind':     apply(s => s.isTailwind = true); break;
        case 'helpinghand':  apply(s => s.isHelpingHand = true); break;
        case 'friendguard':  apply(s => s.isFriendGuard = true); break;
        case 'battery':      apply(s => s.isBattery = true); break;
        case 'powerspot':    apply(s => s.isPowerSpot = true); break;
        /* Entry hazards are deliberately NOT passed to the calculator.
           They are recorded in the field-effect list and shown on the
           battlefield, but they must not reach a damage number.

           The calculator reads them in two places and both are wrong for us:
           `desc.js` folds their chip damage into the KO-chance text ("2HKO
           after Stealth Rock"), and `mechanics/gen789.js` (isSR / spikes)
           switches off Multiscale, Shadow Shield and Tera Shell on the
           reasoning that a Pokemon which switched into hazards cannot still
           be at full HP -- which doubles the damage shown against a
           Dragonite. This layer never applies hazard damage to HP, so the
           snapshot still reads 100% while the calculator is told otherwise;
           the two cannot both be true. Hazards are also stored with
           turns: 99 and never expire, so the suppression would stick for the
           rest of the chart, including for a Pokemon that was already on the
           field when the hazard went up and never switched into it.

           Leech Seed and Salt Cure below are not hazards -- they are
           residual effects on one Pokemon -- so they stay. */
        case 'leechseed':
        case 'seeded':       apply(s => s.isSeeded = true); break;
        case 'saltcure':     apply(s => s.isSaltCured = true); break;
        case 'charge':       apply(s => s.isCharge = true); break;
        default: break;
      }
    });

    // Ruin and aura abilities belong to whoever is on the field.
    const AURA = {
      fairyaura:'isFairyAura', darkaura:'isDarkAura', aurabreak:'isAuraBreak',
      beadsofruin:'isBeadsOfRuin', swordofruin:'isSwordOfRuin',
      tabletsofruin:'isTabletsOfRuin', vesselofruin:'isVesselOfRuin',
    };
    // Cloud Nine / Air Lock the same way: the calculator's own checkAirLock
    // only looks at the two Pokemon actually trading the hit, so in a double
    // battle a Cloud Nine ally sitting in the other active slot was never
    // consulted and weather still applied.
    const WEATHER_SUPPRESSORS = { cloudnine: true, airlock: true };
    if (snap && snap.field) {
      [].concat(snap.field.self || [], snap.field.opp || []).forEach(s => {
        const ms = snap.active[s] || {};
        const ab = toID(ms.ability || (state.pokemon[s] && state.pokemon[s].ability));
        if (AURA[ab]) f[AURA[ab]] = true;
        if (WEATHER_SUPPRESSORS[ab]) f.weather = undefined;
      });
    }

    if (snap && defenderSlot) {
      const dms = snap.active[defenderSlot] || {};
      if (dms.protected) f.defenderSide.isProtected = true;
    }
    return f;
  }

  /* The 0.75x spread reduction applies only when the move actually hits more
     than one Pokemon. With a single target left -- the other foe fainted, or
     the user aimed a spread move at one slot -- the move does full damage, so
     a 2v1 endgame was reading 25% low.

     The calculator derives that purely from move.target (`isSpread` in every
     mechanics module) and it is not an option we can pass. Two levers look
     right and are not:

       * gameType also picks the doubles screen multiplier (2/3 vs 1/2), so
         flipping it to 'Singles' would quietly change Reflect and Light Screen.
       * writing to the Move we build is pointless: calc.calculate() hands the
         mechanics `move.clone()`, and Move.clone() re-derives target from the
         move data, so only the clone's value is ever read.

     So mark our Move and pin `target` on the clone, with a no-op setter. The
     setter matters: Expanding Force (grounded, Psychic Terrain) and
     Terapagos-Stellar's Tera Starstorm re-assign move.target from inside
     calculate(), and a plain value would be overwritten again. Everything else
     in those branches still runs -- the BP boost, the Stellar typing -- because
     move.target is read nowhere else in the mechanics, only in isSpread. */
  function pinSingleTarget(mv) {
    try {
      Object.defineProperty(mv, 'target', {
        get: function () { return 'normal'; },
        set: function () {},
        configurable: true, enumerable: true,
      });
    } catch (e) { try { mv.target = 'normal'; } catch (e2) {} }
  }

  const __origMoveClone = calc.Move.prototype.clone;
  calc.Move.prototype.clone = function () {
    const c = __origMoveClone.call(this);
    if (this.__hitsOne) pinSingleTarget(c);
    return c;
  };

  function forceSingleTarget(mv) {
    mv.__hitsOne = true;   // read by the clone wrapper above
    pinSingleTarget(mv);   // keep the object we hold consistent with the clone
  }

  /* The calculator applies some switch-in boosts to its own copy of each
     Pokemon on EVERY call: Download (gen 4+ and Champions) and, through
     checkEntryBoostAbilities, Intrepid Sword / Dauntless Shield, the four
     Embody Aspects and Special Order (gen 7+ and Champions). The automation
     layer already records those same boosts as visible stat stages in the
     snapshot -- that is the whole point of the dashed chips -- so passing the
     snapshot's stages through unchanged counted them twice. The Regulation M-D
     refresh made this live in Champions (Porygon-Z's Download, Mega
     Tatsugiri's Special Order); it had already been true of Download in gen 9.

     The snapshot is the source of truth, so cancel the calculator's pre-pass:
     run the calculator's OWN functions on a throwaway clone, see what they
     would add, and take exactly that off the copy we hand it. The pre-pass
     then puts it back and the stage the user sees is the stage that is used.
     Using its functions rather than re-implementing their conditions keeps
     this right when upstream changes them (as M-D did, merging checkEmbody
     and checkIntrepidSword into checkEntryBoostAbilities). The clamp at +/-6
     is preserved: the clone already saturates, so a mon at +6 gets nothing
     subtracted and a mon at -6 is handed -7 and lands back on -6. */
  function neutraliseEntryBoosts(mon, other, field) {
    const g = state.gen;
    const steps = [];
    if ((g === 0 || g >= 7) && typeof calc.checkEntryBoostAbilities === 'function')
      steps.push(p => calc.checkEntryBoostAbilities(p, Dex.gen));
    if ((g === 0 || g >= 4) && typeof calc.checkDownload === 'function')
      steps.push(p => calc.checkDownload(p, other, !!(field && field.isWonderRoom)));
    if (!steps.length) return;
    const probe = mon.clone();
    const before = Object.assign({}, probe.boosts);
    steps.forEach(fn => fn(probe));
    Object.keys(probe.boosts).forEach(k => {
      const d = (probe.boosts[k] || 0) - (before[k] || 0);
      if (d) mon.boosts[k] = (mon.boosts[k] || 0) - d;
    });
  }

  /* Beat Up: Smogon's calculator has no implementation at all -- it returns
     0 in every generation, which this layer used to read as "no damage".
     Gen 5+ and Champions: one hit for the user and for every party member
     that has not fainted and has no status, each hit Dark-type with
     5 + floor(that member's base Attack / 10) power, using the USER's Attack
     against the target's Defense. The party is everyone the side brought:
     on the field plus the bench. */
  function beatUpHitters(slot, snap) {
    if (!snap || !snap.field) return [slot];
    const side = sideOf(slot);
    const field = (side === 'self' ? snap.field.self : snap.field.opp) || [];
    const bench = ((snap.back || {})[side]) || [];
    return [].concat(field, bench).filter(s => {
      const p = state.pokemon[s], m = (snap.active || {})[s] || {};
      if (!p || !p.name) return false;
      if (String(m.hp || '100%').indexOf('0%') === 0) return false;
      return s === slot || !m.status;
    });
  }
  function runBeatUp(attackerSlot, defenderSlot, snap, opts, atk, def, field) {
    const hitters = beatUpHitters(attackerSlot, snap);
    const bps = hitters.map(h => {
      const sp = Dex.species(((snap && snap.active[h]) || {}).species || state.pokemon[h].name);
      return 5 + Math.floor(((sp && sp.baseStats) || { atk:0 }).atk / 10);
    });
    const per = bps.map(bp => calc.calculate(Dex.gen, atk, def,
      new calc.Move(Dex.gen, 'Beat Up', { overrides:{ basePower: bp }, isCrit: !!opts.isCrit }), field));
    const res = {
      damage: per.map(r => (typeof r.damage === 'number' ? new Array(16).fill(r.damage) : r.damage)),
      desc: () => { let d = ''; try { d = per[0].desc(); } catch (e) {}
        return 'Beat Up, ' + bps.length + ' hit' + (bps.length > 1 ? 's' : '') +
               ' (' + bps.join(' + ') + ' BP)' + (d ? ' — first hit: ' + d : ''); },
      kochance: () => ({ text: '' }),
    };
    return normalise(res, def);
  }

  /* Moves whose damage is a fraction of HP, which the calculator returns as
     a flat 0 because it is not tracking HP for them. The app does track HP
     (the snapshot's percentages, see buildPokemon), so work them out:
       Super Fang / Nature's Madness  half the target's current HP (min 1)
       Endeavor                       target HP minus the user's HP (0 if not more)
       Fissure, Guillotine, Horn Drill, Sheer Cold   all of it, if it hits
     Found by test/champions.html (every damaging Champions move must
     calculate). Whether the move can touch the target at all is asked of the
     calculator itself -- the same move at 1 BP -- so type immunities,
     Levitate, Wonder Guard and the like stay its business. Sturdy stops an
     OHKO move, an Ice-type is immune to Sheer Cold, and an OHKO move fails
     against a higher-level target. Returns null for any other move. */
  const HALF_HP = new Set(['superfang', 'naturesmadness']);
  const OHKO = new Set(['fissure', 'guillotine', 'horndrill', 'sheercold']);
  function fixedDamage(mv, atk, def, field) {
    const id = toID(mv.name);
    if (!HALF_HP.has(id) && !OHKO.has(id) && id !== 'endeavor') return null;
    const probe = calc.calculate(Dex.gen, atk, def,
      new calc.Move(Dex.gen, mv.name, { overrides: { basePower: 1 } }), field);
    const touches = [].concat(probe.damage).flat().some(d => d > 0);
    const hp = def.originalCurHP != null ? def.originalCurHP : def.rawStats.hp;
    let dmg = 0, why;
    if (!touches) why = 'no effect (immune)';
    else if (HALF_HP.has(id)) { dmg = Math.max(1, Math.floor(hp / 2)); why = 'half of the target\'s current HP'; }
    else if (id === 'endeavor') {
      const mine = atk.originalCurHP != null ? atk.originalCurHP : atk.rawStats.hp;
      dmg = Math.max(0, hp - mine); why = dmg ? 'the target drops to the user\'s HP (' + mine + ')' : 'fails: the target has no more HP than the user';
    } else if (toID(def.ability) === 'sturdy') why = 'fails: Sturdy';
    else if (id === 'sheercold' && def.hasType('Ice')) why = 'fails: Ice-types are immune';
    else if (atk.level < def.level) why = 'fails: the target is a higher level';
    else { dmg = hp; why = 'one-hit KO if it hits'; }
    const res = normalise({ damage: new Array(16).fill(dmg),
      desc: () => atk.name + ' ' + mv.name + ' vs. ' + def.name + ': ' + dmg + ' HP — ' + why,
      kochance: () => ({ text: dmg && dmg >= hp ? 'guaranteed OHKO' : '' }) }, def);
    return res;
  }

  /* ---- Speed and turn order -------------------------------------------
     The number is the calculator's own getFinalSpeed -- stat stages,
     Tailwind, Choice Scarf / Iron Ball, paralysis, the weather and terrain
     abilities, Unburden, Quick Feet, Slow Start, Protosynthesis / Quark
     Drive -- so it is the same Speed the damage maths uses (Gyro Ball,
     Electro Ball). `parts` only explains it, for the tooltip. Priority moves
     are not part of it: this is the order of moves of equal priority. */
  const STAGE = s => (s >= 0 ? (2 + s) / 2 : 2 / (2 - s));
  const fmtX = x => '×' + (Math.round(x * 100) / 100);
  function speedOf(slot, snap, opts) {
    opts = opts || {};
    try {
      let sn = snap;
      if (opts.bench && snap && snap.active[slot]) {   // a benched Pokemon comes in without its stages
        sn = Object.assign({}, snap, { active: Object.assign({}, snap.active,
          { [slot]: Object.assign({}, snap.active[slot], { boosts: {} }) }) });
      }
      const mon = buildPokemon(slot, sn);
      if (!mon) return null;
      const foeSide = sn && sn.field ? sn.field[otherSide(sideOf(slot))] || [] : [];
      const field = buildField(slot, foeSide[0] || null, sn);
      const side = field.attackerSide;
      const speed = calc.getFinalSpeed(Dex.gen, mon, field, side);
      const parts = [];
      const st = (mon.boosts && mon.boosts.spe) || 0;
      if (st) parts.push((st > 0 ? '+' : '') + st + ' ' + fmtX(STAGE(st)));
      if (side.isTailwind) parts.push('Tailwind ×2');
      const w = field.weather || '', t = field.terrain, ab = mon.ability;
      const unburden = mon.hasAbility('Unburden') && mon.abilityOn;
      if (unburden) parts.push('Unburden ×2');
      else if (mon.hasAbility('Chlorophyll') && w.includes('Sun')) parts.push('Chlorophyll ×2');
      else if (mon.hasAbility('Sand Rush') && w === 'Sand') parts.push('Sand Rush ×2');
      else if (mon.hasAbility('Swift Swim') && w.includes('Rain')) parts.push('Swift Swim ×2');
      else if (mon.hasAbility('Slush Rush') && (w === 'Hail' || w === 'Snow')) parts.push('Slush Rush ×2');
      else if (mon.hasAbility('Surge Surfer') && t === 'Electric') parts.push('Surge Surfer ×2');
      else if (mon.hasAbility('Quick Feet') && mon.status) parts.push('Quick Feet ×1.5');
      else if (mon.hasAbility('Slow Start') && mon.abilityOn) parts.push('Slow Start ×0.5');
      else if (mon.hasAbility('Protosynthesis', 'Quark Drive') && calc.isQPActive(mon, field) &&
               calc.getQPBoostedStat(mon, Dex.gen) === 'spe') parts.push(ab + ' ×1.5');
      if (!unburden) {
        if (mon.hasItem('Choice Scarf')) parts.push('Choice Scarf ×1.5');
        else if (mon.hasItem('Iron Ball', 'Macho Brace', 'Power Anklet', 'Power Band', 'Power Belt',
                             'Power Bracer', 'Power Lens', 'Power Weight')) parts.push(mon.item + ' ×0.5');
      }
      if (mon.hasStatus('par') && !mon.hasAbility('Quick Feet')) parts.push('paralysed ×0.5');
      return { slot, speed, raw: mon.rawStats.spe, parts };
    } catch (e) { return null; }
  }

  function trickRoomUp(snap) {
    return ((snap && snap.fieldEffects) || []).some(f => toID(stripEffectPrefix(f.name)) === 'trickroom');
  }

  /* Everyone on the field and not fainted, in the order they move:
     fastest first, slowest first under Trick Room. Equal speeds share a
     rank (tie: random in the game). */
  function turnOrder(snap) {
    if (!snap || !snap.field) return { order: [], trickRoom: false };
    const tr = trickRoomUp(snap);
    const order = [].concat(snap.field.self || [], snap.field.opp || [])
      .filter(s => state.pokemon[s] && state.pokemon[s].name && hpPctOf(snap, s) > 0)
      .map(s => speedOf(s, snap)).filter(Boolean)
      .sort((a, b) => tr ? a.speed - b.speed : b.speed - a.speed);
    order.forEach((o, i) => {
      o.rank = i && order[i - 1].speed === o.speed ? order[i - 1].rank : i + 1;
      o.tied = order.some(x => x !== o && x.speed === o.speed);
    });
    return { order, trickRoom: tr };
  }

  /* Never throws: importing a long replay must not die on one odd move. */
  function run(attackerSlot, moveName, defenderSlot, snap, opts) {
    opts = opts || {};
    try {
      const atk = buildPokemon(attackerSlot, snap);
      const def = buildPokemon(defenderSlot, snap);
      if (!atk || !def) return null;
      const mv = new calc.Move(Dex.gen, moveName, {
        ability: atk.ability, item: atk.item,   // (no 'species': calc dropped it, damage-calc #864)
        useZ: !!opts.useZ, useMax: !!opts.useMax, isCrit: !!opts.isCrit,
      });
      /* Gate on category, not on bp. The calculator stores every
         variable-power move with bp 0 -- Low Kick, Grass Knot, Heavy Slam,
         Heat Crash, Gyro Ball, Electro Ball, Seismic Toss, Night Shade,
         Reversal, Flail, and Regulation M-D's Crush Grip -- and works the
         power out inside calculate(). `!mv.bp` threw all of them away as if
         they were status moves, so none of them ever offered a damage roll. */
      if (!mv || mv.category === 'Status') return null;   // status move: no damage
      if (opts.hitCount === 1) forceSingleTarget(mv);
      const field = opts.field || buildField(attackerSlot, defenderSlot, snap);
      neutraliseEntryBoosts(atk, def, field);
      neutraliseEntryBoosts(def, atk, field);
      if (mv.named('Beat Up') && (state.gen === 0 || state.gen >= 5)) {
        return runBeatUp(attackerSlot, defenderSlot, snap, opts, atk, def, field);
      }
      const fixed = fixedDamage(mv, atk, def, field);
      if (fixed) return fixed;
      const res = normalise(calc.calculate(Dex.gen, atk, def, mv, field), def);
      /* ...but a few of those depend on things the calculator is not told --
         Counter, Mirror Coat and Metal Burst on the damage just taken (Super
         Fang, Endeavor and the OHKO moves are fixedDamage's) -- and come back as
         a flat 0. A 0 there means "unknown", not "immune", so keep the old
         behaviour (no damage modal) rather than offer a roll of nothing. A
         fixed-power move that really does 0 (an immunity, Storm Drain) still
         reports its 0. */
      if (!mv.bp && res.rolls.every(d => !d)) return null;
      return res;
    } catch (e) { return null; }
  }

  /* Result.damage is a number, a 16-roll array, or an array of arrays for a
     multi-hit move. Flatten all three into one comparable shape. */
  function normalise(res, def) {
    let rolls = res.damage;
    if (typeof rolls === 'number') rolls = [rolls];
    else if (Array.isArray(rolls) && Array.isArray(rolls[0])) {
      const hits = rolls;
      rolls = hits[0].map((_, i) => hits.reduce((sum, h) => sum + h[i], 0));
    }
    rolls = (rolls || []).slice();
    const maxHp = def.rawStats.hp;
    const pct = rolls.map(d => (d / maxHp) * 100);
    let desc = '', ko = '';
    try { desc = res.desc(); } catch (e) {}
    try { ko = (res.kochance() || {}).text || ''; } catch (e) {}
    return {
      rolls, pct, maxHp, desc, ko,
      minPct: pct.length ? pct[0] : 0,
      maxPct: pct.length ? pct[pct.length - 1] : 0,
    };
  }

  const ROLL_PRESETS = [
    { label:'Min',  idx:0  }, { label:'Low',  idx:3  }, { label:'Avg', idx:8 },
    { label:'High', idx:12 }, { label:'Max',  idx:15 },
  ];
  const DEFAULT_ROLL = 8;    // the average roll, applied with no extra clicks

  function rollIndexFor(r, idx) {
    if (!r || !r.rolls.length) return 0;
    return clamp(idx, 0, r.rolls.length - 1);
  }

  return { buildPokemon, buildField, maxHP, run, beatUpHitters, speedOf, turnOrder, trickRoomUp, mapWeather, mapTerrain,
           ROLL_PRESETS, DEFAULT_ROLL, rollIndexFor, levelFor };
})();
