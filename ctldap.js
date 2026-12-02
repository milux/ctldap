/**
 * ctldap - ChurchTools LDAP-Wrapper 3.0
 * This tool requires a node.js-Server and a recent version of ChurchTools 3
 * @copyright 2017-2026 Michael Lux
 * @copyright 2019-2020 Matthias Huber
 * @copyright André Schild
 * @licence GNU/GPL v3.0
 */
import fs from "fs";
import ldapjs from "ldapjs";
import pino from "pino";
import { CtldapConfig } from "./ctldap-config.js";
import { patchLdapjsFilters } from "./ldapjs-filter-overrides.js";
const { InsufficientAccessRightsError, InvalidCredentialsError, OtherError, parseDN } = ldapjs;

// Make some ldapjs filters case-insensitive
patchLdapjsFilters();

/**
 * Simple integer range as array, inspired by https://developer.mozilla.org
 * @param start Start integer, inclusive
 * @param end Stop integer, exclusive
 * @return {number[]} Array with number sequence
 */
const range = (start, end) => Array.from({ length: end - start }, (_, i) => start + i);

const config = new CtldapConfig();

// Single pino logger for ctldap and ldapjs. The level is controlled by the existing
// `debug`/`trace` configuration; child loggers add the site name as a structured field.
const logger = pino({
  level: config.trace ? "trace" : (config.debug ? "debug" : "info"),
  transport: {
    target: 'pino-pretty',
    options: {
      colorize: true,
      // Render the site as a prefix and hide the raw field. A string format is required here
      // because the transport runs in a worker thread and cannot receive functions.
      messageFormat: "{if site}{site} - {end}{msg}",
      ignore: "site"
    }
  }
});

const siteLoggers = new Map();

/**
 * Returns a pino child logger bound to the given site.
 * @param {object|string} site The site (or its name) to bind.
 * @return {object} The site-bound pino logger.
 */
function getSiteLogger(site) {
  const name = typeof site === "string" ? site : (site?.name ?? "unknown");
  let siteLogger = siteLoggers.get(name);
  if (!siteLogger) {
    siteLogger = logger.child({ site: name });
    siteLoggers.set(name, siteLogger);
  }
  return siteLogger;
}

export const logTrace = (site, msg) => {
  const siteLogger = getSiteLogger(site);
  // For lazy evaluation
  if (siteLogger.isLevelEnabled("trace")) {
    siteLogger.trace(typeof msg === "function" ? msg() : msg);
  }
}

export const logDebug = (site, msg) => {
  const siteLogger = getSiteLogger(site);
  // For lazy evaluation
  if (siteLogger.isLevelEnabled("debug")) {
    siteLogger.debug(typeof msg === "function" ? msg() : msg);
  }
}

export const logInfo = (site, msg) => {
  getSiteLogger(site).info(typeof msg === "function" ? msg() : msg);
}

export const logWarn = (site, msg) => {
  getSiteLogger(site).warn(typeof msg === "function" ? msg() : msg);
}

export const logError = (site, msg, error) => {
  const siteLogger = getSiteLogger(site);
  const message = typeof msg === "function" ? msg() : msg;
  if (error !== undefined) {
    siteLogger.error({ err: error }, message);
  } else {
    siteLogger.error(message);
  }
}

logDebug({ name: 'root logger' }, "Debug mode enabled, expect lots of output!");

/**
 * Maximum number of IDs listed in a single log message. The remainder is summarized.
 */
const LOG_ID_LIMIT = 10;

/**
 * Upper bound for the number of pages fetched from a single CT API endpoint. Protects against
 * absurd pagination metadata (e.g. a broken `lastPage` value) causing thousands of requests.
 */
const MAX_PAGES = 1000;

/**
 * Formats a list of IDs for logging, optionally with a human-readable label.
 * @param {Array<string|number>} ids The IDs to format.
 * @param {function} [labelFn] Optional function returning a label for an ID.
 * @return {string} Comma-separated, length-limited list of IDs.
 */
function formatIdList(ids, labelFn) {
  const shown = ids.slice(0, LOG_ID_LIMIT).map((id) => {
    const label = labelFn ? labelFn(id) : undefined;
    return label ? `${id} (${label})` : `${id}`;
  });
  const remainder = ids.length - shown.length;
  return shown.join(', ') + (remainder > 0 ? `, … (${remainder} more)` : '');
}

/**
 * Returns the elements of set a that are not contained in set b.
 * @param {Set} a First set.
 * @param {Set} b Second set.
 * @return {Array} Difference a \ b.
 */
function setDifference(a, b) {
  return [...a].filter((value) => !b.has(value));
}

let options = { log: logger };
if (config.ldapCertFilename && config.ldapKeyFilename) {
  const ldapCert = fs.readFileSync(new URL(`./${config.ldapCertFilename}`, import.meta.url), { encoding: "utf8" }),
      ldapKey = fs.readFileSync(new URL(`./${config.ldapKeyFilename}`, import.meta.url), { encoding: "utf8" });
  options = { ...options, certificate: ldapCert, key: ldapKey };
}
const server = ldapjs.createServer(options);

const USERS_KEY = 'users', GROUPS_KEY = 'groups', RAW_DATA_KEY = 'rawData';

/**
 * Retrieves data from cache as a Promise or refreshes the data with the provided (async) factory.
 * @param {object} site - The site for which to query the cache
 * @param {string} key - The cache key
 * @param {function} factory - A function returning a Promise that resolves with the new cache entry or rejects
 */
function getCached(site, key, factory) {
  const cache = site.CACHE;
  const co = cache[key] || { time: -1, entry: null };
  const promise = new Promise((resolve, reject) => {
    const time = new Date().getTime();
    if (time - config.cacheLifetime < co.time) {
      logDebug(site, `Returning cached data for key "${key}".`);
      resolve(co.entry);
    } else {
      if (co.promise) {
        logDebug(site, `Returning pending Promise for cache key "${key}".`);
      } else {
        // Call the factory() function to retrieve the Promise for the fresh entry
        // Either resolve with the new entry (plus cache update), or pass on the rejection
        co.promise = factory().then((result) => {
          logDebug(site, `Store cache entry for cache key "${key}".`)
          co.entry = result;
          co.time = new Date().getTime();
          return result;
        }).catch((error) => {
          if (co.entry !== null) {
            const staleAge = new Date().getTime() - co.time;
            if (config.staleMaxAge < 0 || staleAge <= config.staleMaxAge) {
              logWarn(site, `Cache refresh failed for key "${key}", `
                  + `serving stale data (age: ${Math.round(staleAge / 1000)}s): ${error}`);
              return co.entry;
            }
            logWarn(site, `Cache refresh failed for key "${key}", `
                + `stale data too old (age: ${Math.round(staleAge / 1000)}s, `
                + `max: ${Math.round(config.staleMaxAge / 1000)}s): ${error}`);
          }
          throw error;
        }).finally(() => {
          delete co.promise;
        });
      }
      // Wait until promise resolves
      logDebug(site, `Wait on Promise for cache key "${key}".`)
      co.promise.then(resolve, reject);
    }
  });
  cache[key] = co;
  return promise;
}

/**
 * Fetches all records from a paginated API endpoint.
 * The page count of the last successful refresh is cached per endpoint and used to fetch all
 * pages optimistically in parallel. Page 1 is authoritative for the actual page count; missing
 * pages are fetched afterwards, and surplus optimistically fetched pages are ignored.
 * @param {object} site The site for which this information is requested.
 * @param {string} apiPath The API endpoint to query for all paginated data.
 * @param {object} [searchParams] Additional search params (query parameters)
 */
async function fetchAllPaginated(site, apiPath, searchParams= {}) {
  // Pagination information is cached per endpoint and query, because the number of pages differs
  // between endpoints (and even more so when their page sizes differ).
  const pCache = site.CACHE.pagination;
  const cacheKey = `${apiPath}?${JSON.stringify(searchParams)}`;

  // Closure for fetching a single page
  const fetchPage = (page) => {
    const promise = site.api.get(apiPath, {
      searchParams: {
        ...searchParams,
        page
      }
    }).then(
      (result) => ({ page, result }),
      (error) => {
        logWarn(site, `CT API request for /api/${apiPath} page ${page} failed: ${error}`);
        throw error;
      }
    );
    // Optimistic parallel fetches can turn out to be beyond the last page (when the number of
    // pages shrank). Such requests must not cause an unhandled rejection; pages that are actually
    // needed are awaited below and still surface their error.
    promise.catch(() => {});
    return promise;
  };

  // The number of pages rarely changes, so optimistically fetch all pages in parallel using the
  // count cached for this endpoint (default: 1 page). Because pages are appended in ascending
  // order, the array index (minus one) is the page number.
  const assumedPages = Math.min(Math.max(1, Number(pCache[cacheKey]) || 1), MAX_PAGES);
  const prefetched = range(1, assumedPages + 1).map(fetchPage);

  // Page 1 is authoritative for the actual number of pages.
  const first = await prefetched[0];
  const pagination = first.result?.['meta']?.['pagination'];
  if (!pagination || typeof pagination !== 'object') {
    throw new Error(`Unexpected response from /api/${apiPath}: missing meta.pagination`);
  }
  const nPages = Math.max(1, Number(pagination['lastPage']) || 1);
  if (nPages > MAX_PAGES) {
    throw new Error(`/api/${apiPath} reports ${nPages} pages, which exceeds the sanity limit of `
        + `${MAX_PAGES}; refusing to request that many pages`);
  }
  if (assumedPages !== nPages) {
    logDebug(site, () => `Page count of /api/${apiPath} changed from ${assumedPages} to ${nPages}.`);
  }
  pCache[cacheKey] = nPages;

  // Fetch pages that were not covered by the optimistic prefetch.
  if (nPages > assumedPages) {
    prefetched.push(...range(assumedPages + 1, nPages + 1).map(fetchPage));
  }

  // Await exactly the pages that are needed. Optimistically fetched pages beyond nPages (if the
  // page count shrank) are ignored, including any errors they may produce.
  const results = (await Promise.all(prefetched.slice(0, nPages)))
      .map((entry) => entry.result);

  // Collect all data via flatMap() and remove duplicates (e.g. if a page was returned twice)
  const records = results.flatMap((r) => Array.isArray(r?.['data']) ? r['data'] : []);
  const uniqueRecords = new Map();
  records.forEach((record) => {
    const key = record?.['id'] ?? JSON.stringify(record);
    if (!uniqueRecords.has(key)) {
      uniqueRecords.set(key, record);
    }
  });
  const deduplicated = [...uniqueRecords.values()];
  if (deduplicated.length !== records.length) {
    logWarn(site, `/api/${apiPath} returned ${records.length - deduplicated.length} duplicate record(s), `
        + `using ${deduplicated.length} unique record(s).`);
  }

  // Refuse to apply an incomplete snapshot: a missing record would look like a deletion to
  // clients such as Nextcloud and can trigger spurious membership changes (and e-mails).
  const expectedTotal = Number(pagination['total']);
  if (Number.isFinite(expectedTotal) && expectedTotal > 0 && deduplicated.length < expectedTotal) {
    throw new Error(`/api/${apiPath} returned ${deduplicated.length} record(s), `
        + `but CT reports a total of ${expectedTotal}; refusing incomplete data`);
  }

  logDebug(site, () => `Fetched ${deduplicated.length} record(s) from /api/${apiPath} in ${nPages} page(s).`);
  return deduplicated;
}

/**
 * Fetches all mappings of persons and groups.
 * @param {object} site The site for which this information is requested.
 */
async function fetchMemberships(site) {
  const result = await site.api.get('groups/members', {
    searchParams: {"with_deleted": false}
  });
  if (!Array.isArray(result?.['data'])) {
    throw new Error("Unexpected response from /api/groups/members: \"data\" is not an array");
  }
  const pagination = result?.['meta']?.['pagination'];
  if (pagination && Number(pagination['lastPage']) > 1) {
    // Unlike /persons and /groups, this endpoint is expected to return all memberships at once.
    // If ChurchTools ever paginates it, silently using only the first page would remove users
    // from (almost) all groups in Nextcloud.
    throw new Error(`/api/groups/members unexpectedly returned paginated data `
        + `(lastPage=${pagination['lastPage']}); refusing truncated membership data`);
  }
  const expectedTotal = Number(pagination?.['total']);
  if (Number.isFinite(expectedTotal) && expectedTotal > 0 && result['data'].length < expectedTotal) {
    throw new Error(`/api/groups/members returned ${result['data'].length} membership(s), `
        + `but CT reports a total of ${expectedTotal}; refusing incomplete data`);
  }
  logDebug(site, () => `fetchMemberships done: ${result['data'].length} membership(s)`);
  return result['data'];
}

/**
 * Fetches all persons and computes dn values.
 * Persons are filtered by accepted invitations, because uninvited users cannot do logins anyway.
 * @param {object} site The site for which this information is requested.
 */
async function fetchPersons(site) {
  const data = await fetchAllPaginated(site, 'persons', { limit: 500 });
  logDebug(site, "fetchPersons done");
  const personMap = {};
  data.forEach((p) => {
    if (p['invitationStatus'] === "accepted") {
      personMap[p['id']] = p;
      p.dn = site.compatTransform(site.fnUserDn(p['cmsUserId']));
    }
  });
  logDebug(site, () => `fetchPersons done: ${Object.keys(personMap).length} accepted person(s) `
      + `out of ${data.length}`);
  return personMap;
}

/**
 * Fetches all groups and computes dn values and "special classes" for custom LDAP objectClass attributes.
 * @param {object} site The site for which this information is requested.
 */
async function fetchGroups(site) {
  const data = await fetchAllPaginated(site, 'groups', { limit: 100 });
  const groupMap = {};
  const sgmKeys = Object.keys(site.specialGroupMappings);
  data.forEach((g) => {
    // Strip some irrelevant information
    delete g['settings'];
    delete g['roles'];
    // Pre-compute the "distinguished name" of this group for LDAP
    g.dn = site.compatTransform(site.fnGroupDn(g['name']));
    const info = g['information'];
    g.specialClasses = sgmKeys.filter((k) => info[k])
    groupMap[g['id']] = g;
  });

  // Nextcloud identifies LDAP groups by their display name, which is derived from the group
  // name. If two ChurchTools groups share a name, they end up with the same DN and group ID,
  // and the memberships of either group can seemingly appear/disappear between syncs.
  const groupsByDn = new Map();
  Object.values(groupMap).forEach((g) => {
    if (!groupsByDn.has(g.dn)) {
      groupsByDn.set(g.dn, []);
    }
    groupsByDn.get(g.dn).push(g);
  });
  groupsByDn.forEach((groups, dn) => {
    if (groups.length > 1) {
      logWarn(site, `Group DN collision: ${groups.length} groups map to "${dn}" `
          + `(ids/names: ${groups.map((g) => `${g['id']} "${g['name']}"`).join(', ')}). `
          + `Nextcloud cannot distinguish these groups, memberships may alternate between them.`);
    }
  });
  Object.values(groupMap).forEach((g) => {
    if (!g['name'] || !g['name'].trim()) {
      logWarn(site, `Group with ID ${g['id']} has an empty name; its LDAP DN will be ambiguous.`);
    }
  });

  logDebug(site, () => `fetchGroups done: ${Object.keys(groupMap).length} group(s)`);
  return groupMap;
}

/**
 * Fetches all group types from person master data.
 * @param {object} site The site for which this information is requested.
 */
async function fetchGroupTypes(site) {
  const result = await site.api.get('person/masterdata');
  logDebug(site, "fetchGroupTypes done");
  const groupTypes = {};
  // noinspection JSUnresolvedFunction
  result['data']['groupTypes'].forEach((gt) => groupTypes[gt['id']] = gt['name']);
  return groupTypes;
}

/**
 * Logs the differences between two successfully loaded snapshots. This makes it possible to
 * see whether an unexpected membership change originates from ChurchTools/ctldap or from a
 * client (e.g. Nextcloud's LDAP group sync) interpreting the data incorrectly.
 * @param {object} site The site the snapshot belongs to.
 * @param {object|null} previous The previous snapshot, if any.
 * @param {object} next The newly loaded snapshot.
 */
function logSnapshotDiff(site, previous, next) {
  const nPersons = Object.keys(next.personMap).length;
  const nGroups = Object.keys(next.groupMap).length;
  const nMemberships = next.memberships.length;
  const nMappedMemberships = Object.values(next.g2p).reduce((n, ids) => n + ids.length, 0);
  logInfo(site, `Snapshot refreshed: ${nPersons} person(s), ${nGroups} group(s), `
      + `${nMemberships} raw membership(s), ${nMappedMemberships} usable membership(s)`);
  if (!previous) {
    logInfo(site, "No previous snapshot available for comparison (first successful refresh).");
    return;
  }

  const groupLabel = (id) => {
    const name = previous.groupMap[id]?.['name'] ?? next.groupMap[id]?.['name'];
    return name ? `"${name}"` : undefined;
  };
  const personLabel = (id) => {
    const p = previous.personMap[id] ?? next.personMap[id];
    return p ? p['cmsUserId'] : undefined;
  };

  const previousGroups = new Set(Object.keys(previous.groupMap));
  const nextGroups = new Set(Object.keys(next.groupMap));
  const removedGroups = setDifference(previousGroups, nextGroups);
  const addedGroups = setDifference(nextGroups, previousGroups);
  if (removedGroups.length > 0) {
    logWarn(site, `Snapshot no longer contains ${removedGroups.length} group(s): `
        + formatIdList(removedGroups, groupLabel));
  }
  if (addedGroups.length > 0) {
    logInfo(site, `Snapshot contains ${addedGroups.length} new group(s): `
        + formatIdList(addedGroups, groupLabel));
  }

  const previousPersons = new Set(Object.keys(previous.personMap));
  const nextPersons = new Set(Object.keys(next.personMap));
  const removedPersons = setDifference(previousPersons, nextPersons);
  const addedPersons = setDifference(nextPersons, previousPersons);
  if (removedPersons.length > 0) {
    logWarn(site, `Snapshot no longer contains ${removedPersons.length} person(s): `
        + formatIdList(removedPersons, personLabel));
  }
  if (addedPersons.length > 0) {
    logDebug(site, `Snapshot contains ${addedPersons.length} new person(s): `
        + formatIdList(addedPersons, personLabel));
  }

  // Report changes of individual group memberships. Mass removals are the most interesting
  // case, because Nextcloud will remove (and later re-add) those users, sending e-mails.
  const allGroupIds = new Set([...Object.keys(previous.g2p), ...Object.keys(next.g2p)]);
  let removedMemberships = 0, addedMemberships = 0, changedGroups = 0;
  const massRemovals = [];
  allGroupIds.forEach((groupId) => {
    const before = new Set(previous.g2p[groupId] ?? []);
    const after = new Set(next.g2p[groupId] ?? []);
    const removed = setDifference(before, after);
    const added = setDifference(after, before);
    if (removed.length === 0 && added.length === 0) {
      return;
    }
    changedGroups++;
    removedMemberships += removed.length;
    addedMemberships += added.length;
    const label = groupLabel(groupId);
    logDebug(site, () => `Membership change in group ${groupId}${label ? ` ${label}` : ''}: `
        + `+${added.length} (${formatIdList(added, personLabel)}), `
        + `-${removed.length} (${formatIdList(removed, personLabel)})`);
    if (removed.length > 0 && before.size > 0 && nextGroups.has(groupId)) {
      const ratio = removed.length / before.size;
      if (removed.length >= 3 && ratio >= 0.5) {
        massRemovals.push(`${groupId}${label ? ` ${label}` : ''}: -${removed.length}/${before.size}`);
      }
    }
  });
  if (changedGroups > 0) {
    logInfo(site, `Membership changes in ${changedGroups} group(s): `
        + `${addedMemberships} added, ${removedMemberships} removed.`);
  }
  if (massRemovals.length > 0) {
    logWarn(site, `Mass membership removal detected in ${massRemovals.length} group(s): `
        + massRemovals.slice(0, LOG_ID_LIMIT).join('; ')
        + (massRemovals.length > LOG_ID_LIMIT ? `; … (${massRemovals.length - LOG_ID_LIMIT} more)` : ''));
  }
}

/**
 * Collects all required group and user information and computes group-to-users and user-to-groups mappings.
 * @param {object} site The site for which this information is requested.
 */
async function fetchAll(site) {
  return await getCached(site, RAW_DATA_KEY, async () => {
    // The previous snapshot is still the current cache entry while the factory runs, so it can
    // be used for change detection (and to detect data loss on the ChurchTools side).
    const previous = site.CACHE[RAW_DATA_KEY]?.entry ?? null;
    const [personMap, groupMap, memberships, groupTypes] = await Promise.all([
      fetchPersons(site), fetchGroups(site), fetchMemberships(site), fetchGroupTypes(site)
    ]);
    // Create membership mappings
    const g2p = {}, p2g = {};
    memberships.forEach((m) => {
      const { personId, groupId } = m;
      // Only map persons/groups that have not been filtered
      if ((personId in personMap) && (groupId in groupMap)) {
        // Entry for group-to-persons-mappings
        if (!g2p[groupId]) {
          g2p[groupId] = [personId];
        } else {
          g2p[groupId].push(personId);
        }
        // Entry for person-to-groups-mappings
        if (!p2g[personId]) {
          p2g[personId] = [groupId];
        } else {
          p2g[personId].push(groupId);
        }
      }
    });
    const snapshot = { groupTypes, g2p, p2g, personMap, groupMap };
    logSnapshotDiff(site, previous, { ...snapshot, memberships });
    return snapshot;
  });
}

/**
 * Serializes a DN exactly like ldapjs serializes the DN of a search result. ldapjs hex-escapes
 * every non-ASCII byte of a DN ("ü" becomes "\c3\bc"), while `ldap-escape` (used by fnUserDn and
 * fnGroupDn) only escapes ASCII special characters and leaves non-ASCII characters as raw UTF-8.
 * Attribute values that contain DNs (memberOf, uniqueMember) must use the same byte string as the
 * DN of the respective entry, because LDAP clients may compare DNs verbatim (Nextcloud hashes them
 * with sha256 to resolve DNs to names). Otherwise groups/users with non-ASCII names cannot be
 * resolved by such clients.
 * @param {object} site The site the DN belongs to (used for warning logs).
 * @param {string} dn The DN as built from ChurchTools data.
 * @returns {string} The normalized, RFC 4514 escaped DN.
 */
function toLdapDnString(site, dn) {
  try {
    return parseDN(dn).toString();
  } catch (error) {
    logWarn(site, `Could not normalize DN "${dn}" for LDAP output: ${error.message}`);
    return dn;
  }
}

/**
 * Retrieves the users for the processed request as a Promise.
 * @param {object} req - Request object
 * @param {object} _res - Response object
 * @param {function} next - Next handler function of filter chain
 */
function requestUsers(req, _res, next) {
  const site = req.site;
  req.usersPromise = getCached(site, USERS_KEY, async () => {
    const { p2g, personMap, groupMap } = await fetchAll(site);
    // memberOf must contain the DNs in the same serialized form as the group entries themselves
    const groupDns = new Map(
        Object.entries(groupMap).map(([id, g]) => [id, toLdapDnString(site, g.dn)])
    );
    let newCache = Object.entries(personMap).map(([id, p]) => {
      const cn = p['cmsUserId'];
      const email = site.compatTransformEmail(p['email']);
      return {
        dn: p.dn,
        attributes: {
          cn,
          displayName: `${p['firstName']} ${p['lastName']}`,
          id,
          uid: cn,
          nsUniqueId: `u${id}`,
          givenName: p['firstName'],
          street: p['street'],
          telephoneMobile: p['mobile'],
          telephoneHome: p['phonePrivate'],
          postalCode: p['zip'],
          l: p['city'],
          sn: p['lastName'],
          email,
          mail: email,
          objectClass: [
            'person',
            'CTPerson',
            // Map special CT field names of associated groups to the LDAP objectClass names defined in configuration.
            ...(p2g[id] || [])
                .flatMap((gid) => groupMap[gid].specialClasses)
                .map((key) => site.specialGroupMappings[key]['personClass'])
          ],
          memberOf: (p2g[id] || []).map((gid) => groupDns.get(String(gid)))
        }
      };
    });
    newCache = site.uniqueEmails(newCache);
    // Virtual admin user
    if (site.ldapPassword !== undefined) {
      const cn = site.ldapUser;
      newCache.push({
        dn: site.compatTransform(site.fnUserDn(cn)),
        attributes: {
          cn,
          displayname: "LDAP Administrator",
          id: 0,
          uid: cn,
          nsUniqueId: "u0",
          givenName: "LDAP Administrator",
          objectClass: ['person'],
        }
      });
    }
    logDebug(site, () => `Updated users: ${newCache.length}`);
    return newCache;
  });
  return next();
}

/**
 * Retrieves the groups for the processed request as a Promise.
 * @param {object} req - Request object
 * @param {object} _res - Response object
 * @param {function} next - Next handler function of filter chain
 */
function requestGroups(req, _res, next) {
  const site = req.site;
  req.groupsPromise = getCached(site, GROUPS_KEY, async () => {
    const { groupTypes, g2p, personMap, groupMap } = await fetchAll(site);
    // uniqueMember must contain the DNs in the same serialized form as the user entries themselves
    const personDns = new Map(
        Object.entries(personMap).map(([id, p]) => [id, toLdapDnString(site, p.dn)])
    );
    const newCache = Object.entries(groupMap).map(([id, g]) => {
      const cn = g['name'];
      const info = g['information'];
      const groupType = groupTypes[info['groupTypeId']];
      const objectClasses = ["group", "CTGroup" + groupType.charAt(0).toUpperCase() + groupType.slice(1),
        // Map observed special CT field names to the LDAP objectClass names defined in configuration.
        ...g.specialClasses.map((key) => site.specialGroupMappings[key]['groupClass'])];
      return {
        dn: g.dn,
        attributes: {
          cn,
          displayname: g['name'],
          id,
          nsUniqueId: `g${id}`,
          objectClass: objectClasses,
          uniqueMember: (g2p[id] || []).map((pid) => personDns.get(String(pid)))
        }
      };
    });
    logDebug(site, () => `Updated groups: ${newCache.length}`);
    return newCache;
  });
  return next();
}

/**
 * Validates root user authentication by comparing the bind DN with the configured admin DN.
 * @param {object} req - Request object
 * @param {object} _res - Response object
 * @param {function} next - Next handler function of filter chain
 */
function authorize(req, _res, next) {
  if (!req.connection.ldap.bindDN.equals(req.site.adminDn)) {
    logWarn(req.site, "Rejected search without proper binding!");
    return next(new InsufficientAccessRightsError());
  }
  return next();
}

/**
 * Performs debug logging if debug mode is enabled.
 * @param {object} req - Request object
 * @param {object} _res - Response object
 * @param {function} next - Next handler function of filter chain
 */
function searchLogging(req, _res, next) {
  logDebug(req.site, () => `SEARCH base object: ${req.dn.toString()} scope: ${req.scopeName}`);
  logDebug(req.site, () => `Filter: ${req.filter.toString()}`);
  return next();
}

/**
 * Evaluates req.usersPromise and sends matching elements to the client.
 * @param {object} req - Request object
 * @param {object} res - Response object
 * @param {function} next - Next handler function of filter chain
 */
function sendUsers(req, res, next) {
  req.usersPromise.then((users) => {
    users.forEach((u) => {
      if ((req.checkAll || req.dn.equals(u.dn)) && req.filter.matches(u.attributes, false)) {
        logTrace(req.site, () => `MatchUser: ${u.dn.toString()}`);
        res.send(u);
      }
    });
    return next();
  }, (error) => {
    logError(req.site, "Error whilst retrieving users: ", error);
    return next(new OtherError());
  });
}

/**
 * Evaluates req.groupsPromise and sends matching elements to the client.
 * @param {object} req - Request object
 * @param {object} res - Response object
 * @param {function} next - Next handler function of filter chain
 */
function sendGroups(req, res, next) {
  req.groupsPromise.then((groups) => {
    groups.forEach((g) => {
      if ((req.checkAll || req.dn.equals(g.dn)) && req.filter.matches(g.attributes, false)) {
        logTrace(req.site, () => `MatchGroup: ${g.dn}`);
        res.send(g);
      }
    });
    return next();
  }, (error) => {
    logError(req.site, "Error whilst retrieving groups: ", error);
    return next(new OtherError());
  });
}

/**
 * Calls the res.end() function to finalize successful chain processing.
 * @param {object} _req - Request object
 * @param {object} res - Response object
 * @param {function} next - Next handler function of filter chain
 */
function endSuccess(_req, res, next) {
  res.end();
  return next();
}

/**
 * Checks the given credentials against the credentials in the config file or against the ChurchTools API.
 * @param {object} req - Request object
 * @param {object} _res - Response object
 * @param {function} next - Next handler function of filter chain
 */
async function authenticate(req, _res, next) {
  const site = req.site;
  if (req.dn === site.adminDn) {
    logDebug(site, () => `Admin bind with DN "${req.dn}"`);
    // If ldapPassword is undefined, try a default ChurchTools authentication with this user
    if (site.ldapPassword) {
      try {
        await site.authenticateAdmin(req.credentials);
        logDebug(site, "Admin bind successful");
        return next();
      } catch (error) {
        logError(site, "Invalid password for admin bind or auth error: ", error);
        return next(new InvalidCredentialsError());
      }
    } else {
      logDebug(site, "ldapPassword is undefined, trying ChurchTools authentication...")
    }
  } else {
    logDebug(site, () => `Bind user with DN "${req.dn}"`);
  }
  const username = parseDN(req.dn).rdnAt(0).getValue("cn");
  try {
    await site.loginApi.post('login', {
      json: {
        "username": username,
        "password": req.credentials
      }
    });
    logDebug(site, `Authentication successful for "${username}"`);
    return next();
  } catch (error) {
    if (error.response?.statusCode === 400) {
      logWarn(site, `Authentication error (CT API HTTP 400) occurred for "${username}" (probably wrong password): ${error}`);
      return next(new InvalidCredentialsError());
    } else {
      logError(site, `Authentication error for "${username}": ${error}`);
      return next(new OtherError());
    }
  }
}

config.sites.forEach((site) => {
  // Login bind for user
  server.bind(`ou=users,o=${site.name}`, (req, _res, next) => {
    req.site = site;
    next();
  }, authenticate, endSuccess);

  // Search implementation for user search
  server.search(`ou=users,o=${site.name}`, (req, _res, next) => {
    req.site = site;
    next();
  }, searchLogging, authorize, (req, _res, next) => {
    logDebug(site, "Search for users");
    req.checkAll = req.scopeName !== "base" && req.dn.length === 2;
    return next();
  }, requestUsers, sendUsers, endSuccess);

  // Search implementation for group search
  server.search(`ou=groups,o=${site.name}`, (req, _res, next) => {
    req.site = site;
    next();
  }, searchLogging, authorize, (req, _res, next) => {
    logDebug(site, "Search for groups");
    req.checkAll = req.scopeName !== "base" && req.dn.length === 2;
    return next();
  }, requestGroups, sendGroups, endSuccess);

  // Search implementation for user and group search
  server.search(`o=${site.name}`, (req, _res, next) => {
    req.site = site;
    next();
  }, searchLogging, authorize, (req, _res, next) => {
    logDebug(site, "Search for users and groups combined");
    req.checkAll = req.scopeName === "subtree";
    return next();
  }, requestUsers, requestGroups, sendUsers, sendGroups, endSuccess);
});

// Search implementation for basic search for Directory Information Tree and the LDAP Root DSE
server.search('', (req, res) => {
  // noinspection JSUnresolvedVariable
  logDebug({ name: req.dn.o }, "Empty request, return directory information");
  // noinspection JSUnresolvedVariable
  const obj = {
    "attributes": {
      "objectClass": ["top", "OpenLDAProotDSE"],
      "subschemaSubentry": ["cn=subschema"],
      "namingContexts": `o=${req.dn.o}`,
    },
    "dn": "",
  };

  if (req.filter.matches(obj.attributes, false)) {
    res.send(obj);
  }

  res.end();
}, endSuccess);

// Start LDAP server
server.listen(parseInt(config.ldapPort), config.ldapIp, () => {
  logDebug({ name: 'root logger' }, `ChurchTools-LDAP-Wrapper listening @ ${server.url}`);
});
