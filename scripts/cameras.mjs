// SPDX-License-Identifier: AGPL-3.0-or-later
// Vigie : prépare le calque « Caméras recensées », les caméras de surveillance cartographiées par des
// bénévoles sur OpenStreetMap (man_made=surveillance), avec leur champ de vision estimé.
// Usage : npm run cameras                  (télécharge les extraits Geofabrik de la France, environ 5 Go)
//         node scripts/cameras.mjs --pbf=extrait.osm.pbf [--pbf=autre.osm.pbf] [--sortie=dossier]
// À relancer à chaque mise à jour des données (une fois par mois, avec la carte, suffit largement).
//
// Le téléphone ne demande jamais rien à un autre service : interroger Overpass depuis le téléphone dirait
// à un tiers quelle zone la personne regarde. C'est donc ce script, sur le serveur, qui lit les extraits
// OpenStreetMap et range les caméras par carrés d'environ 6 km (tuiles de zoom 12), servis par Vigie
// comme des fichiers. Un carré demandé montre au serveur la zone regardée moins finement que les
// morceaux de carte, qu'il voit déjà.
//
// Petit serveur : l'extrait est lu au fil du téléchargement, un bloc à la fois (32 Mo au plus), et
// n'est jamais écrit sur le disque. Le résultat est écrit à côté, puis remplace l'ancien d'un coup :
// une construction ratée (réseau coupé, empreinte fausse) laisse les caméras en place intactes.
//
// Champ de vision : le modèle de Surveillance under Surveillance (sunders.uber.space).
// Données © contributeurs OpenStreetMap, licence ODbL.

import { createHash } from 'node:crypto';
import { createReadStream, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { brotliCompressSync, constants as zlib, inflateSync } from 'node:zlib';
import { Config } from '../config.js';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
export const ZOOM = 12; // carrés d'environ 6 km de côté en France

// Extraits de Geofabrik : la métropole avec la Corse, puis chaque département d'outre-mer (à part chez
// eux). Chaque fichier vient avec son empreinte MD5, vérifiée avant de garder quoi que ce soit.
const GEOFABRIK = 'https://download.geofabrik.de/europe/france';
const EXTRAITS = ['france', 'guadeloupe/guadeloupe', 'martinique/martinique', 'guyane/guyane', 'reunion/reunion', 'mayotte/mayotte'];

// ------------------------------------------------------------------ modèle de champ de vision

const POINTS = {
    N: 0, NNE: 22.5, NE: 45, ENE: 67.5, E: 90, ESE: 112.5, SE: 135, SSE: 157.5,
    S: 180, SSW: 202.5, SW: 225, WSW: 247.5, W: 270, WNW: 292.5, NW: 315, NNW: 337.5,
};
const nombre = (v) => {
    if (v == null) return null;
    const x = parseFloat(String(v).replace(',', '.'));
    return Number.isFinite(x) ? x : null;
};
// Directions de la caméra en degrés (0 = nord, sens des aiguilles d'une montre), ou null
function directions(t) {
    const v = t['camera:direction'] ?? t.direction ?? t['surveillance:direction'];
    if (v == null) return null;
    const out = [];
    for (const morceau of String(v).split(';')) {
        const m = morceau.trim().toUpperCase();
        if (m in POINTS) out.push(POINTS[m]);
        else if (/^-?\d+(\.\d+)?$/.test(m)) out.push(((parseFloat(m) % 360) + 360) % 360);
    }
    return out.length ? out : null;
}
// Recopie de getCameraAngleType() de Sunders : camera:angle à 0° = horizontale, 90° = vers le sol
function typeAngle(a) {
    let t = 'regular';
    const tmp = (a + 90) / 180;
    const r = tmp % 1;
    if (Math.floor(tmp) % 2 !== 0) t = 'opposite';
    if ((t === 'regular' && r >= 175.5 / 180) || (t === 'opposite' && r <= 4.5 / 180)) t = 'ground';
    else if ((t === 'opposite' && r >= 175.5 / 180) || (t === 'regular' && r <= 4.5 / 180)) t = 'sky';
    return t;
}

// Une caméra qui peut filmer la rue. Les gardiens (surveillance:type=guard) ne sont pas des caméras ;
// une caméra d'intérieur filme un magasin ou une station, pas la rue.
export function estCamera(t) {
    if (t.man_made !== 'surveillance') return false;
    const st = t['surveillance:type'];
    if (st && st !== 'camera' && st !== 'ALPR') return false;
    return !/indoor/.test(t.surveillance || '');
}

// Champ de vision estimé, en mètres et en degrés : { r } pour un cercle, { r, demi, dirs } pour des
// cônes (demi-angle de chaque côté de chaque direction), { r: 0 } pour une caméra tournée vers le ciel.
// Portée : 7 fois la hauteur, 5 m de hauteur si elle manque (bornée entre 3 et 12 m), soit 35 m.
export function champ(t) {
    const hauteur = nombre(t.height);
    const R = 7 * (hauteur == null ? 5 : Math.min(12, Math.max(3, hauteur)));
    const type = t['camera:type'] || '';
    const dirs = directions(t);
    if ((type === 'fixed' || type === 'static') && dirs) {
        const a = Math.abs(nombre(t['camera:angle']) ?? 15);
        const k = typeAngle(a);
        if (k === 'sky') return { r: 0 };
        if (k === 'ground') return { r: R / 12 };
        // Fixe et orientée : cône de 60°, raccourci selon son inclinaison
        return { r: R * Math.abs(Math.cos((a * Math.PI) / 180)), demi: 30, dirs: k === 'opposite' ? dirs.map((d) => (d + 180) % 360) : dirs };
    }
    // Dôme orienté : demi-cercle. Mobile, panoramique, sans direction ou de type inconnu : cercle complet
    if (dirs && !/^(panning|panorama)/.test(type)) return { r: R, demi: 90, dirs };
    return { r: R };
}

// Une caméra dans un carré : [lat, lng, portée] (cercle) ou [lat, lng, portée, demi-angle, dir1, dir2…].
// Au mètre près (5 décimales) : ce sont des données publiques, rien ne vient d'un téléphone.
export function encoder(lat, lng, c) {
    const out = [Number(lat.toFixed(5)), Number(lng.toFixed(5)), Math.round(c.r)];
    if (c.dirs) out.push(c.demi, ...c.dirs.map((d) => Math.round(d) % 360));
    return out;
}

export function tuile(lat, lng, z = ZOOM) {
    const n = 2 ** z;
    const r = (lat * Math.PI) / 180;
    return [Math.floor(((lng + 180) / 360) * n), Math.floor(((1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2) * n)];
}

const dansLesZones = (lat, lng) => Config.zones.some(([, [w, s, e, n]]) => lng >= w && lng <= e && lat >= s && lat <= n);

// ------------------------------------------------------------------ lecture d'un extrait .osm.pbf
// Format : https://wiki.openstreetmap.org/wiki/PBF_Format. Un petit lecteur protobuf suffit : on ne
// garde que les points (nodes) étiquetés man_made=surveillance, tout le reste est sauté.

// Chaque lecture reste dans son message : un fichier abîmé s'arrête net, au lieu de lire au-delà
const ABIME = 'bloc abîmé : ce n\'est pas un extrait .osm.pbf valide';
class Pb {
    constructor(b, p = 0, e = b.length) { this.b = b; this.p = p; this.e = Math.min(e, b.length); }
    get more() { return this.p < this.e; }
    // Entier jusqu'à 2^53 (identifiants et coordonnées OSM y tiennent largement), 10 octets au plus
    varint() {
        let r = 0;
        let m = 1;
        let x;
        let n = 0;
        do {
            if (this.p >= this.e || ++n > 10) throw new Error(ABIME);
            x = this.b[this.p++];
            r += (x & 0x7f) * m;
            m *= 128;
        } while (x & 0x80);
        return r;
    }
    svarint() {
        const v = this.varint();
        return v % 2 ? -(v + 1) / 2 : v / 2;
    }
    // int64 (complément à deux sur 10 octets quand il est négatif)
    int64() {
        const v = this.varint();
        return v >= 2 ** 63 ? v - 2 ** 64 : v;
    }
    // Champ de longueur variable : [début, fin] dans le tampon
    span() {
        const n = this.varint();
        if (n > this.e - this.p) throw new Error(ABIME);
        const s = this.p;
        this.p += n;
        return [s, this.p];
    }
    skip(wire) {
        if (wire === 0) this.varint();
        else if (wire === 1) this.p += 8;
        else if (wire === 2) this.span();
        else if (wire === 5) this.p += 4;
        else throw new Error(`champ protobuf inattendu (type ${wire})`);
        if (this.p > this.e) throw new Error(ABIME);
    }
}

const packed = (b, [s, e], signed) => {
    const r = new Pb(b, s, e);
    const out = [];
    while (r.more) out.push(signed ? r.svarint() : r.varint());
    return out;
};

// Lit `n` octets dans une suite de morceaux (téléchargement ou fichier), sans tout garder en mémoire.
// Ce qui tient dans un seul morceau est rendu sans copie ; un bloc à cheval est copié une fois.
function lecteur(morceaux) {
    const it = morceaux[Symbol.asyncIterator]();
    const file = [];
    let tete = 0; // déjà lu dans file[0]
    let dispo = 0;
    let fini = false;
    const avancer = (k) => {
        tete += k;
        dispo -= k;
        if (tete === file[0].length) {
            file.shift();
            tete = 0;
        }
    };
    return async (n) => {
        while (dispo < n && !fini) {
            const { value, done } = await it.next();
            if (done) {
                fini = true;
                break;
            }
            const b = Buffer.isBuffer(value) ? value : Buffer.from(value.buffer, value.byteOffset, value.byteLength);
            if (b.length) file.push(b);
            dispo += b.length;
        }
        if (dispo < n) {
            if (dispo === 0) return null; // fin propre, entre deux blocs
            throw new Error('extrait tronqué');
        }
        if (file[0].length - tete >= n) {
            const out = file[0].subarray(tete, tete + n);
            avancer(n);
            return out;
        }
        const out = Buffer.allocUnsafe(n);
        for (let o = 0; o < n;) {
            const k = Math.min(n - o, file[0].length - tete);
            file[0].copy(out, o, tete, tete + k);
            o += k;
            avancer(k);
        }
        return out;
    };
}

// Un bloc décompressé fait moins de 32 Mio (règle du format) : au-delà, arrêt avant d'épuiser la mémoire
const MAX_BLOC = 32 * 1024 * 1024;
function decompresser(blob) {
    const r = new Pb(blob);
    while (r.more) {
        const k = r.varint();
        const f = k >>> 3;
        if (f === 1 && (k & 7) === 2) {
            // Bloc non compressé
            const [s, e] = r.span();
            if (e - s > MAX_BLOC) throw new Error('bloc trop grand');
            return blob.subarray(s, e);
        }
        if (f === 3 && (k & 7) === 2) return inflateSync(blob.subarray(...r.span()), { maxOutputLength: MAX_BLOC });
        if (f === 4 || f === 5 || f === 6 || f === 7) throw new Error('compression de l\'extrait non prise en charge (zlib seulement)');
        r.skip(k & 7);
    }
    throw new Error('bloc vide');
}

// En-tête de l'extrait : date des données (osmosis_replication_timestamp, en secondes)
function lireEntete(b) {
    const r = new Pb(b);
    let date = null;
    while (r.more) {
        const k = r.varint();
        if (k >>> 3 === 32 && (k & 7) === 0) date = new Date(r.varint() * 1000).toISOString();
        else r.skip(k & 7);
    }
    return { date };
}

const SURVEILLANCE = Buffer.from('surveillance');

// Un bloc de données : appelle onCamera(tags, lat, lng, id) pour chaque point man_made=surveillance,
// et compte les lignes et relations ainsi étiquetées (non reprises : quelques-unes sur des milliers)
function lireBloc(b, onCamera, compte) {
    // Presque aucun bloc ne contient le mot : on les saute sans rien décoder
    if (b.indexOf(SURVEILLANCE) === -1) return;
    const r = new Pb(b);
    let table = null;
    const groupes = [];
    let gran = 100;
    let latOff = 0;
    let lonOff = 0;
    while (r.more) {
        const k = r.varint();
        const f = k >>> 3;
        if (f === 1) table = r.span();
        else if (f === 2) groupes.push(r.span());
        else if (f === 17) gran = r.varint();
        else if (f === 19) latOff = r.int64();
        else if (f === 20) lonOff = r.int64();
        else r.skip(k & 7);
    }
    if (!table) return;
    const chaines = [];
    const t = new Pb(b, ...table);
    while (t.more) {
        const k = t.varint();
        if (k >>> 3 === 1) chaines.push(b.toString('utf8', ...t.span()));
        else t.skip(k & 7);
    }
    const iMan = chaines.indexOf('man_made');
    const iSurv = chaines.indexOf('surveillance');
    if (iMan < 0 || iSurv < 0) return;
    const coord = (v, off) => (off + gran * v) * 1e-9;
    const tags = (ks, vs) => Object.fromEntries(ks.map((kk, i) => [chaines[kk], chaines[vs[i]]]));
    const marque = (ks, vs) => ks.some((kk, i) => kk === iMan && vs[i] === iSurv);

    for (const g of groupes) {
        const gr = new Pb(b, ...g);
        while (gr.more) {
            const k = gr.varint();
            const f = k >>> 3;
            if ((k & 7) !== 2) {
                gr.skip(k & 7);
                continue;
            }
            const [s, e] = gr.span();
            if (f === 2) lireDenses(b, s, e, iMan, iSurv, chaines, latOff, lonOff, gran, onCamera);
            else if (f === 1 || f === 3 || f === 4) {
                // Point isolé (rare), ligne ou relation
                const o = new Pb(b, s, e);
                let id = 0;
                let ks = [];
                let vs = [];
                let lat = 0;
                let lon = 0;
                while (o.more) {
                    const kk = o.varint();
                    const ff = kk >>> 3;
                    if (ff === 1) id = f === 1 ? o.svarint() : o.int64();
                    else if (ff === 2 && (kk & 7) === 2) ks = packed(b, o.span());
                    else if (ff === 3 && (kk & 7) === 2) vs = packed(b, o.span());
                    else if (f === 1 && ff === 8) lat = o.svarint();
                    else if (f === 1 && ff === 9) lon = o.svarint();
                    else o.skip(kk & 7);
                }
                if (!marque(ks, vs)) continue;
                if (f === 1) onCamera(tags(ks, vs), coord(lat, latOff), coord(lon, lonOff), id);
                else compte.horsPoints++;
            }
        }
    }
}

// Points « denses » : identifiants et coordonnées codés en écarts, étiquettes à la suite (k, v, …, 0)
function lireDenses(b, s, e, iMan, iSurv, chaines, latOff, lonOff, gran, onCamera) {
    const r = new Pb(b, s, e);
    let ids = null;
    let lats = null;
    let lons = null;
    let kv = null;
    while (r.more) {
        const k = r.varint();
        const f = k >>> 3;
        if (f === 1) ids = r.span();
        else if (f === 8) lats = r.span();
        else if (f === 9) lons = r.span();
        else if (f === 10) kv = r.span();
        else r.skip(k & 7);
    }
    if (!ids || !kv) return; // aucun point étiqueté dans ce groupe
    const ri = new Pb(b, ...ids);
    const ra = new Pb(b, ...lats);
    const ro = new Pb(b, ...lons);
    const rk = new Pb(b, ...kv);
    let id = 0;
    let lat = 0;
    let lon = 0;
    const paire = [];
    while (ri.more) {
        id += ri.svarint();
        lat += ra.svarint();
        lon += ro.svarint();
        paire.length = 0;
        let cam = false;
        for (let kk = rk.varint(); kk !== 0; kk = rk.varint()) {
            const vv = rk.varint();
            paire.push(kk, vv);
            if (kk === iMan && vv === iSurv) cam = true;
        }
        if (!cam) continue;
        const t = {};
        for (let i = 0; i < paire.length; i += 2) t[chaines[paire[i]]] = chaines[paire[i + 1]];
        onCamera(t, (latOff + gran * lat) * 1e-9, (lonOff + gran * lon) * 1e-9, id);
    }
}

// Lit un extrait complet, morceau par morceau. Renvoie la date des données.
export async function lirePbf(morceaux, onCamera, compte = { horsPoints: 0 }) {
    const lire = lecteur(morceaux);
    let date = null;
    let entete = false;
    let blocs = 0;
    for (;;) {
        // Chaque bloc décompressé (2 à 32 Mo) attend le ramasse-miettes : sans le forcer, des centaines
        // de Mo s'accumulaient (npm run cameras lance Node avec --expose-gc)
        if (++blocs % 8 === 0) globalThis.gc?.();
        const taille = await lire(4);
        if (!taille) break;
        const n = taille.readUInt32BE(0);
        if (n > 64 * 1024) throw new Error('en-tête de bloc trop grand : ce n\'est pas un extrait .osm.pbf');
        const brut = await lire(n);
        if (!brut) throw new Error('extrait tronqué');
        const h = new Pb(brut);
        let type = '';
        let longueur = 0;
        while (h.more) {
            const k = h.varint();
            if (k >>> 3 === 1) type = h.b.toString('utf8', ...h.span());
            else if (k >>> 3 === 3) longueur = h.varint();
            else h.skip(k & 7);
        }
        if (longueur > 64 * 1024 * 1024) throw new Error('bloc trop grand');
        const blob = await lire(longueur);
        if (!blob) throw new Error('extrait tronqué');
        if (type === 'OSMHeader') {
            entete = true;
            date = lireEntete(decompresser(blob)).date;
        } else if (type === 'OSMData') {
            lireBloc(decompresser(blob), onCamera, compte);
        }
    }
    // Un fichier vide, ou sans en-tête, n'est pas un extrait : il ne doit rien remplacer
    if (!entete) throw new Error('aucun en-tête : ce n\'est pas un extrait .osm.pbf');
    return date;
}

// ------------------------------------------------------------------ téléchargement

// Suit un téléchargement : empreinte MD5, avancement, et arrêt s'il ne vient plus rien pendant 2 min
async function* suivre(corps, hash, total, nom, arret) {
    let recu = 0;
    let palier = 0;
    for await (const m of corps) {
        arret();
        hash.update(m);
        recu += m.length;
        if (total && recu / total >= palier) {
            console.log(`  ${nom} : ${Math.round((recu / total) * 100)} % (${Math.round(recu / 1e6)} Mo)`);
            palier += 0.1;
        }
        yield m;
    }
}

async function telecharger(extrait, onCamera, compte) {
    const version = JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;
    const ctrl = new AbortController();
    let minuterie = 0;
    const arret = () => {
        clearTimeout(minuterie);
        minuterie = setTimeout(() => ctrl.abort(), 120_000);
    };
    arret();
    try {
        const headers = { 'User-Agent': `Vigie/${version} (cameras recensees)` };
        const res = await fetch(`${GEOFABRIK}/${extrait}-latest.osm.pbf`, { headers, signal: ctrl.signal });
        if (!res.ok) throw new Error(`${extrait} : réponse ${res.status} de Geofabrik`);
        // Le fichier daté vers lequel « latest » renvoie : son empreinte ne change pas en cours de route
        const md5 = await fetch(`${res.url}.md5`, { headers, signal: ctrl.signal });
        if (!md5.ok) throw new Error(`${extrait} : empreinte introuvable (${md5.status})`);
        const attendu = (await md5.text()).trim().split(/\s+/)[0];
        const hash = createHash('md5');
        const nom = path.basename(res.url);
        console.log(`${nom} : ${Math.round(Number(res.headers.get('content-length') || 0) / 1e6)} Mo, lu au fil du téléchargement`);
        const date = await lirePbf(suivre(res.body, hash, Number(res.headers.get('content-length') || 0), nom, arret), onCamera, compte);
        if (hash.digest('hex') !== attendu) throw new Error(`${nom} : empreinte MD5 différente, téléchargement abîmé`);
        return date;
    } finally {
        clearTimeout(minuterie);
    }
}

// ------------------------------------------------------------------ construction

// Lit les sources, range les caméras par carré, écrit le tout dans `sortie` (remplacé d'un coup).
// sources : chemins de fichiers .osm.pbf ; vide = téléchargement des extraits Geofabrik.
export async function construire({ sources = [], sortie = Config.camerasDir || path.join(ROOT, 'cameras') } = {}) {
    // La sortie est remplacée en entier : un dossier qui n'est pas déjà un dossier de caméras n'est
    // jamais touché (une erreur de chemin n'efface rien). Vérifié avant de télécharger quoi que ce soit.
    if (existsSync(sortie) && !existsSync(path.join(sortie, 'meta.json')) && readdirSync(sortie).length) {
        throw new Error(`${sortie} n'est pas un dossier de caméras (pas de meta.json), rien n'y est touché`);
    }
    const t0 = Date.now();
    let pic = 0;
    const mesure = setInterval(() => { pic = Math.max(pic, process.memoryUsage().rss); }, 200);
    const carres = new Map(); // "x/y" -> caméras encodées
    const vues = new Set();
    const prises = new Set(); // caméras déjà prises, au mètre près et au même champ
    const compte = { horsPoints: 0, ecartees: 0, horsZone: 0, doublons: 0 };
    const onCamera = (t, lat, lng, id) => {
        if (vues.has(id)) return;
        vues.add(id);
        if (!estCamera(t)) return void compte.ecartees++;
        if (!dansLesZones(lat, lng)) return void compte.horsZone++;
        const [x, y] = tuile(lat, lng);
        const cle = `${x}/${y}`;
        const e = encoder(lat, lng, champ(t));
        // La même caméra saisie deux fois dans OpenStreetMap : une seule sur la carte. Deux caméras d'un
        // même mât tournées chacune de son côté restent deux.
        const k = e.join(',');
        if (prises.has(k)) return void compte.doublons++;
        prises.add(k);
        if (!carres.has(cle)) carres.set(cle, []);
        carres.get(cle).push(e);
    };
    const dates = [];
    try {
        if (sources.length) {
            for (const f of sources) dates.push(await lirePbf(createReadStream(f, { highWaterMark: 1 << 20 }), onCamera, compte));
        } else {
            for (const e of EXTRAITS) dates.push(await telecharger(e, onCamera, compte));
        }
    } finally {
        clearInterval(mesure);
    }
    if (!carres.size) throw new Error('aucune caméra trouvée dans les extraits');

    // Écrit à côté, puis remplace d'un coup. Dossiers de travail propres à ce processus : deux préparations
    // lancées en même temps ne mélangent jamais leurs carrés, et seul un dossier complet est mis en place.
    const neuf = `${sortie}.nouveau-${process.pid}`;
    const ancien = `${sortie}.ancien-${process.pid}`;
    rmSync(neuf, { recursive: true, force: true });
    try {
        return ecrire(carres, dates, sortie, neuf, ancien, t0, pic, compte);
    } catch (e) {
        rmSync(neuf, { recursive: true, force: true });
        throw e;
    }
}

function ecrire(carres, dates, sortie, neuf, ancien, t0, pic, compte) {
    const empreinte = createHash('sha256');
    let octets = 0;
    let brut = 0;
    let cameras = 0;
    let plusGros = { cle: '', octets: 0, cameras: 0 };
    for (const cle of [...carres.keys()].sort()) {
        const liste = carres.get(cle).sort((a, b) => a[0] - b[0] || a[1] - b[1]);
        const json = Buffer.from(JSON.stringify(liste));
        const br = brotliCompressSync(json, { params: { [zlib.BROTLI_PARAM_QUALITY]: 11, [zlib.BROTLI_PARAM_SIZE_HINT]: json.length } });
        const [x, y] = cle.split('/');
        mkdirSync(path.join(neuf, String(ZOOM), x), { recursive: true });
        writeFileSync(path.join(neuf, String(ZOOM), x, `${y}.json.br`), br);
        empreinte.update(cle).update(json);
        octets += br.length;
        brut += json.length;
        cameras += liste.length;
        if (br.length > plusGros.octets) plusGros = { cle, octets: br.length, cameras: liste.length };
    }
    const valides = dates.filter(Boolean).sort();
    const meta = {
        zoom: ZOOM,
        // Date des données : la plus ancienne des sources (chaque extrait a la sienne)
        date: valides[0] || null,
        version: empreinte.digest('hex').slice(0, 8),
        cameras,
        carres: carres.size,
        octets,
    };
    mkdirSync(neuf, { recursive: true });
    writeFileSync(path.join(neuf, 'meta.json'), `${JSON.stringify(meta, null, 2)}\n`);
    rmSync(ancien, { recursive: true, force: true });
    if (existsSync(sortie)) renameSync(sortie, ancien);
    try {
        renameSync(neuf, sortie);
    } catch (e) {
        // Une autre préparation a pris la place entre-temps : l'ancien dossier revient s'il manque,
        // sinon il ne sert plus
        if (!existsSync(sortie) && existsSync(ancien)) renameSync(ancien, sortie);
        else rmSync(ancien, { recursive: true, force: true });
        throw e;
    }
    rmSync(ancien, { recursive: true, force: true });

    const mo = (n) => `${(n / 1e6).toFixed(1)} Mo`;
    console.log(`${cameras} caméras dans ${carres.size} carrés : ${mo(octets)} compressés (${mo(brut)} en clair), dans ${sortie}`);
    console.log(`Plus gros carré : ${plusGros.cle} (${plusGros.cameras} caméras, ${Math.round(plusGros.octets / 1000)} Ko)`);
    console.log(`Écartées : ${compte.ecartees} (gardiens, intérieur), ${compte.horsZone} hors des zones de Vigie, ${compte.horsPoints} dessinées en ligne ou en surface (non reprises), ${compte.doublons} en double (même point, même champ)`);
    console.log(`Données du ${meta.date || 'jour inconnu'}, version ${meta.version}, en ${Math.round((Date.now() - t0) / 1000)} s, mémoire au plus ${mo(pic)}`);
    return { ...meta, brut, plusGros, compte, pic };
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
    const args = process.argv.slice(2);
    const usage = 'Usage : npm run cameras   (extraits Geofabrik de la France, environ 5 Go lus au fil du téléchargement)\n'
        + '        node scripts/cameras.mjs --pbf=extrait.osm.pbf [--pbf=autre.osm.pbf] [--sortie=dossier]';
    if (args.includes('--help') || args.includes('-h')) {
        console.log(usage);
        process.exit(0);
    }
    // Une option mal écrite ne doit jamais lancer, à la place, le téléchargement de toute la France
    const inconnues = args.filter((a) => !/^--(pbf|sortie)=./.test(a));
    if (inconnues.length) {
        console.error(`Option inconnue : ${inconnues.join(' ')}\n${usage}`);
        process.exit(1);
    }
    const sources = args.filter((a) => a.startsWith('--pbf=')).map((a) => a.slice(6));
    const sortie = args.find((a) => a.startsWith('--sortie='))?.slice(9);
    try {
        await construire({ sources, ...(sortie ? { sortie: path.resolve(sortie) } : {}) });
    } catch (e) {
        console.error(`Caméras non préparées : ${e.message}. Celles déjà en place sont gardées.`);
        process.exit(1);
    }
}
