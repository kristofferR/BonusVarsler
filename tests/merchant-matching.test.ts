import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import type { FeedData, MerchantOffer } from "../src/core/feed.ts";
import {
  compareCashbackRates,
  findBestOffer,
  parseCashbackRate,
} from "../src/core/merchant-matching.ts";
import { DOMAIN_ALIASES } from "../src/config/domain-aliases.ts";
import { SERVICES_FALLBACK, type ServiceRegistry } from "../src/config/services.ts";

const sitelist: FeedData = JSON.parse(
  readFileSync(new URL("../sitelist.json", import.meta.url), "utf8")
);

function normalizePathPrefixRef(pathname: string, caseSensitive = false): string {
  const normalized = pathname.startsWith("/") ? pathname : `/${pathname}`;
  const withoutTrailingSlash = normalized.replace(/\/+$/, "") || "/";
  return caseSensitive ? withoutTrailingSlash : withoutTrailingSlash.toLowerCase();
}

function offerMatchesPathRef(offer: MerchantOffer, currentPathname: string): boolean {
  if (!offer.matchPathPrefix) return true;
  const caseSensitive = Boolean(offer.matchPathCaseSensitive);
  const currentPath = normalizePathPrefixRef(currentPathname, caseSensitive);
  const offerPath = normalizePathPrefixRef(offer.matchPathPrefix, caseSensitive);
  if (offerPath === "/") return currentPath === "/";
  return currentPath === offerPath || currentPath.startsWith(`${offerPath}/`);
}

function getOfferPathSpecificityRef(offer: MerchantOffer): number {
  if (!offer.matchPathPrefix) return -1;
  return normalizePathPrefixRef(offer.matchPathPrefix, Boolean(offer.matchPathCaseSensitive)).length;
}

/** Reference implementation mirroring the original filter + sort algorithm */
function referenceFindBestOffer(
  feed: FeedData,
  host: string,
  enabledServices: string[],
  services: ServiceRegistry,
  currentPathname = "/"
): MerchantOffer | null {
  const tryHostRef = (h: string) => {
    if (feed.merchants[h]) return feed.merchants[h];
    const noWww = h.replace(/^www\./, "");
    if (noWww !== h && feed.merchants[noWww]) return feed.merchants[noWww];
    if (!h.startsWith("www.") && feed.merchants["www." + h]) return feed.merchants["www." + h];
    return null;
  };

  let merchant = tryHostRef(host);
  if (!merchant && DOMAIN_ALIASES[host]) {
    merchant = tryHostRef(DOMAIN_ALIASES[host]);
  }
  if (!merchant) {
    const noWww = host.replace(/^www\./, "");
    if (DOMAIN_ALIASES[noWww]) {
      merchant = tryHostRef(DOMAIN_ALIASES[noWww]);
    }
  }
  if (!merchant?.offers) return null;

  const available = merchant.offers.filter(
    (offer) => enabledServices.includes(offer.serviceId) && offerMatchesPathRef(offer, currentPathname)
  );
  if (available.length === 0) return null;

  available.sort((a, b) => {
    const specA = getOfferPathSpecificityRef(a);
    const specB = getOfferPathSpecificityRef(b);
    if (specA !== specB) return specB - specA;
    const rateA = parseCashbackRate(a.cashbackDescription, services[a.serviceId]?.pointValueNok);
    const rateB = parseCashbackRate(b.cashbackDescription, services[b.serviceId]?.pointValueNok);
    return compareCashbackRates(rateA, rateB);
  });

  return available[0] ?? null;
}

describe("findBestOffer equivalence against real sitelist.json", () => {
  const services: ServiceRegistry = { ...SERVICES_FALLBACK, ...sitelist.services };
  const allServiceIds = Object.keys(services);
  const merchantHosts = Object.keys(sitelist.merchants);

  test("matches the reference filter+sort result for every merchant across service sets", () => {
    expect(merchantHosts.length).toBeGreaterThan(900);

    const subsets = [
      allServiceIds,
      ["trumf", "remember", "spenn"],
      ["sas", "dnb", "obos"],
      ["trumf"],
    ];

    for (const enabled of subsets) {
      for (const host of merchantHosts) {
        const expected = referenceFindBestOffer(sitelist, host, enabled, services);
        const actual = findBestOffer(sitelist, host, enabled, services)?.offer ?? null;
        expect(actual).toEqual(expected);
      }
    }
  });

  test("resolves www variations and all domain aliases identically to reference", () => {
    for (const host of merchantHosts.slice(0, 150)) {
      const flipped = host.startsWith("www.") ? host.slice(4) : `www.${host}`;
      const expected = referenceFindBestOffer(sitelist, flipped, allServiceIds, services);
      const actual = findBestOffer(sitelist, flipped, allServiceIds, services)?.offer ?? null;
      expect(actual).toEqual(expected);
    }

    for (const aliasHost of Object.keys(DOMAIN_ALIASES)) {
      for (const candidate of [aliasHost, `www.${aliasHost}`]) {
        const expected = referenceFindBestOffer(sitelist, candidate, allServiceIds, services);
        const actual = findBestOffer(sitelist, candidate, allServiceIds, services)?.offer ?? null;
        expect(actual).toEqual(expected);
      }
    }
  });
});

describe("findBestOffer ranking, specificity, and tie-breaking", () => {
  const allServices = Object.keys(SERVICES_FALLBACK);

  function makeFeed(offers: MerchantOffer[]): FeedData {
    return {
      version: 2,
      services: SERVICES_FALLBACK,
      merchants: {
        "shop.example": {
          hostName: "shop.example",
          name: "Shop Example",
          offers,
        },
      },
    };
  }

  test("prefers higher path specificity over higher generic cashback rate", () => {
    const feed = makeFeed([
      { serviceId: "trumf", urlName: "generic", cashbackDescription: "10%" },
      {
        serviceId: "remember",
        urlName: "subpath",
        cashbackDescription: "2%",
        matchPathPrefix: "/electronics",
      },
      {
        serviceId: "dnb",
        urlName: "deep",
        cashbackDescription: "1%",
        matchPathPrefix: "/electronics/audio/",
      },
    ]);

    expect(findBestOffer(feed, "shop.example", allServices, SERVICES_FALLBACK, "/")?.offer.urlName).toBe(
      "generic"
    );
    expect(
      findBestOffer(feed, "shop.example", allServices, SERVICES_FALLBACK, "/electronics/tv")?.offer.urlName
    ).toBe("subpath");
    expect(
      findBestOffer(feed, "shop.example", allServices, SERVICES_FALLBACK, "/electronics/audio/headphones")
        ?.offer.urlName
    ).toBe("deep");
  });

  test("respects case-sensitive path prefixes", () => {
    const feed = makeFeed([
      {
        serviceId: "trumf",
        urlName: "cs",
        cashbackDescription: "5%",
        matchPathPrefix: "/VIP",
        matchPathCaseSensitive: true,
      },
      { serviceId: "remember", urlName: "fallback", cashbackDescription: "2%" },
    ]);

    expect(
      findBestOffer(feed, "shop.example", allServices, SERVICES_FALLBACK, "/vip")?.offer.urlName
    ).toBe("fallback");
    expect(
      findBestOffer(feed, "shop.example", allServices, SERVICES_FALLBACK, "/VIP/deals")?.offer.urlName
    ).toBe("cs");
  });

  test("preserves original array order on exact ties", () => {
    const feed = makeFeed([
      { serviceId: "remember", urlName: "first", cashbackDescription: "5%" },
      { serviceId: "trumf", urlName: "second", cashbackDescription: "5%" },
    ]);

    expect(findBestOffer(feed, "shop.example", allServices)?.offer.urlName).toBe("first");
  });

  test("prefers non-variable over variable rate and percentage over equal fixed amount", () => {
    const variableVsFixedRate = makeFeed([
      { serviceId: "remember", urlName: "var", cashbackDescription: "Opptil 5%" },
      { serviceId: "trumf", urlName: "range", cashbackDescription: "3-5%" },
      { serviceId: "obos", urlName: "exact", cashbackDescription: "5%" },
    ]);
    expect(findBestOffer(variableVsFixedRate, "shop.example", allServices)?.offer.urlName).toBe("exact");

    // 5% of 500 kr === 25 kr -> percentage wins tie
    const percentVsFixedNok = makeFeed([
      { serviceId: "remember", urlName: "fixed", cashbackDescription: "25 kr" },
      { serviceId: "trumf", urlName: "pct", cashbackDescription: "5%" },
    ]);
    expect(findBestOffer(percentVsFixedNok, "shop.example", allServices)?.offer.urlName).toBe("pct");
  });

  test("ranks point-based offers (SAS EuroBonus and Spenn) accurately alongside percentages", () => {
    const feed = makeFeed([
      { serviceId: "sas", urlName: "sas-offer", cashbackDescription: "25 poeng / 100 kr" }, // 2.5%
      { serviceId: "spenn", urlName: "spenn-offer", cashbackDescription: "4 Spenn / 10 kr" }, // 4%
      { serviceId: "trumf", urlName: "trumf-offer", cashbackDescription: "3,5%" },
    ]);
    expect(findBestOffer(feed, "shop.example", allServices)?.offer.serviceId).toBe("spenn");
  });

  test("returns null when enabledServices is empty and supports legacy Trumf-only feeds", () => {
    const unified = makeFeed([{ serviceId: "trumf", urlName: "a", cashbackDescription: "3%" }]);
    expect(findBestOffer(unified, "shop.example", [])).toBeNull();

    const legacy: FeedData = {
      merchants: {
        "old.example": {
          hostName: "old.example",
          name: "Old Store",
          urlName: "old-store",
          cashbackDescription: "4%",
        },
      },
    };
    expect(findBestOffer(legacy, "old.example", ["remember"])).toBeNull();
    const match = findBestOffer(legacy, "old.example", ["trumf"]);
    expect(match?.offer.serviceId).toBe("trumf");
    expect(match?.cashbackDescription).toBe("4%");
  });
});
