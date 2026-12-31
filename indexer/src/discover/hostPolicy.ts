import type { HostSourceType } from '../types.js';

export const FIRST_PARTY_ORDERING_DOMAINS = [
  'toasttab.com',
  'square.site',
  'squareup.com',
  'menufy.com',
  'clover.com',
  'chownow.com',
  'getbento.com',
  'bentobox.com',
  'slicelife.com',
  'popmenu.com',
  'beyondmenu.com',
  'spoton.com',
  'orderspoon.com',
  'smartonlineorder.com',
  'skytab.com',
  'olo.com',
  'order.online',
  'eatstreet.com',
  'toast.site',
  'orderonline.com',
  'chownow.app',
  'hungerrush.com',
  'fantuanorder.com',
  'mealkeyway.com',
  'zmenu.com',
  'gloriafood.com',
  'ezcater.com',
  'dine.online',
  'mybistro.online',
  'direct.chownow.com',
  // Regional SoCal, Asian & NYC first-party ordering SPAs
  'snackpass.co',
  'owner.com',
  'menusifu.com',
  'tryotter.com',
  'odeko.com',
  'joe.coffee',
  'gotab.io',
  'lunchbox.io',
  'incentivio.com',
  'upserve.com',
  'order.store',
  'qmenu.us',
  'orders.co',
  'thanx.com',
  'pos.chowbus.com',
  'easywayordering.com',
];

export const LINK_HUB_DOMAINS = [
  'linktr.ee',
  'beacons.ai',
  'bio.site',
  'taplink.cc',
  'campsite.bio',
  'solo.to',
];

export const THIRD_PARTY_MARKETPLACE_DOMAINS = [
  'doordash.com',
  'ubereats.com',
  'grubhub.com',
  'seamless.com',
  'postmates.com',
  'yelp.com',
  'yelp.to',
  'facebook.com',
  'fb.com',
  'instagram.com',
  'instagr.am',
  'tripadvisor.com',
  'singleplatform.com',
  'sirved.com',
  'restaurantji.com',
  'restaurantguru.com',
  'menupix.com',
  'allmenus.com',
  // Regional, Asian & NYC delivery marketplaces (passive fallback_url only)
  'caviar.com',
  'trycaviar.com',
  'hungrypanda.co',
  'hungrypanda.com',
  'chowbus.com',
  'fantuan.com',
  'fantuan.ca',
  'fantuanus.com',
  'ricepo.com',
  'delivery.com',
  'eat24.com',
  'ritual.co',
  'roaminghunger.com',
];

export const REJECTED_JUNK_DOMAINS = [
  'newsbreak.com',
  'wikipedia.org',
  'linkedin.com',
  'twitter.com',
  'x.com',
  'tiktok.com',
  'youtube.com',
  'youtu.be',
  'mapquest.com',
  'yellowpages.com',
  'bbb.org',
  'reddit.com',
  'google.com',
  'goo.gl',
  'maps.app.goo.gl',
  'apple.com',
  'bing.com',
  'foursquare.com',
  'nextdoor.com',
  'pinterest.com',
  'chamberofcommerce.com',
  'dnb.com',
  'opencorporates.com',
  'indeed.com',
  'glassdoor.com',
  'hub.biz',
  // Non-food strip-mall / corporate / gas / retail domains caught in pilot
  'exxon.com',
  'shell.us',
  'shell.com',
  'chevron.com',
  'valero.com',
  'westernunion.com',
  'marriott.com',
  'hilton.com',
  'hyatt.com',
  'crateandbarrel.com',
  'sprouts.com',
  'target.com',
  'walmart.com',
  'safeway.com',
  'walgreens.com',
  'cvs.com',
  // Travel guides & directory aggregators that list unrelated restaurants
  'wanderlog.com',
  'wheree.com',
  'menuwithprice.com',
  'menuswithprice.com',
  'zomato.com',
  'sluurpy.com',
  'eater.com',
  'theinfatuation.com',
  'timeout.com',
  'michelin.com',
  'findglocal.com',
  'cybo.com',
  'birdeye.com',
  'mapcarta.com',
  'groupon.com',
  'rossstores.com',
  '24hourfitness.com',
  'speedway.com',
  'city-data.com',
  'compass-usa.com',
  'cafebonappetit.com',
  'patch.com',
  'sevenrooms.com',
  'atly.com',
  '76.com',
  'uber.com',
  'clubdemo.com',
  // Legacy directory/aggregator & reservation-only domains caught in SF Overture dry-run
  'menupages.com',
  'placestars.com',
  'yahoo.com',
  'citysearch.com',
  'locu.com',
  'superpages.com',
  'manta.com',
  'merchantcircle.com',
  'opentable.com',
  // Reservation, ticketing, mail-order shipping, surplus & event platforms
  'resy.com',
  'exploretock.com',
  'tock.com',
  'tockhq.com',
  'tableagent.com',
  'reserve.com',
  'eventbrite.com',
  'ticketmaster.com',
  'axs.com',
  'stubhub.com',
  'vividseats.com',
  'dice.fm',
  'ra.co',
  'livenation.com',
  'feverup.com',
  'goldbelly.com',
  'mealpal.com',
  'toogoodtogo.com',
  // LA, OC & NYC editorial, tourism & travel guides
  'gayot.com',
  'zagat.com',
  'laist.com',
  'latimes.com',
  'lamag.com',
  'laweekly.com',
  'secretlosangeles.com',
  'discoverlosangeles.com',
  'visitcalifornia.com',
  'visitwesthollywood.com',
  'santamonica.com',
  'visitpasadena.com',
  'visitlongbeach.com',
  'visitburbank.com',
  'visitmarinadelrey.com',
  'lovebeverlyhills.com',
  'downtownla.com',
  'welikela.com',
  'thrillist.com',
  'fodors.com',
  'frommers.com',
  'lonelyplanet.com',
  'atlasobscura.com',
  'bringfido.com',
  'happycow.net',
  'visittheoc.com',
  'visitanaheim.org',
  'visitnewportbeach.com',
  'visitlagunabeach.com',
  'surfcityusa.com',
  'orangecoast.com',
  'ocweekly.com',
  'grubstreet.com',
  'nymag.com',
  'nytimes.com',
  'nydailynews.com',
  'whereyoueat.com',
  'nyctourism.com',
  'nycgo.com',
  'gothamist.com',
  'secretnyc.co',
  'bonappetit.com',
  // Legacy business directories, travel booking, beer/wine check-ins & social/messaging
  'yp.com',
  'yellowbot.com',
  'dexknows.com',
  'whitepages.com',
  'brownbook.net',
  'hotfrog.com',
  'cylex.us.com',
  'cylex-usa.com',
  'ezlocal.com',
  'usarestaurants.info',
  'menuism.com',
  'urbanspoon.com',
  'nicelocal.com',
  'usplaces.com',
  'local.com',
  'judysbook.com',
  'insiderpages.com',
  'angi.com',
  'angieslist.com',
  'bizapedia.com',
  'buzzfile.com',
  'zoominfo.com',
  'alignable.com',
  'trustpilot.com',
  'showmelocal.com',
  'bestprosintown.com',
  'threebestrated.com',
  'swarmapp.com',
  'untappd.com',
  'beeradvocate.com',
  'vivino.com',
  'expedia.com',
  'booking.com',
  'hotels.com',
  'trip.com',
  'threads.net',
  'bsky.app',
  'wa.me',
  'whatsapp.com',
  't.me',
  'snapchat.com',
  'vimeo.com',
  'spotify.com',
  // Shopping-center, mall & food-hall directory hosts (OC / SoCal)
  'southcoastplaza.com',
  'irvinespectrumcenter.com',
  'fashionisland.com',
  'shopirvinecompany.com',
  'shopthemarketplace.com',
  'simon.com',
  'westfield.com',
  'bellaterra-hb.com',
  'gopacificcity.com',
  'thesourceoc.com',
  'lidomarinavillage.com',
  'outletsatsanclemente.com',
  'tanger.com',
  'anaheimpackingdistrict.com',
  'rodeopublicmarket.com',
  'thetrademarketplace.com',
  '4thstreetmarket.com',
  'steelcraftlb.com',
  // Studios, theme parks, aerospace, airports, venues, hospitals, supermarkets, cinemas, foodservice & hotels
  'warnerbros.com',
  'sonypictures.com',
  'paramount.com',
  'disney.com',
  'disneyland.disney.go.com',
  'disneyland.com',
  'disneyparks.disney.go.com',
  'thewaltdisneycompany.com',
  'disneylandclub33.com',
  '21royaldisneyland.com',
  'foxstudios.com',
  'universalstudioshollywood.com',
  'sixflags.com',
  'spacex.com',
  'northropgrumman.com',
  'rtx.com',
  'boeing.com',
  'riotgames.com',
  'snap.com',
  'netflix.com',
  'dodgers.com',
  'angelsbaseball.com',
  'mlb.com',
  'sofistadium.com',
  'cryptoarena.com',
  'intuitdome.com',
  'thekiaforum.com',
  'hollywoodbowl.com',
  'rosebowlstadium.com',
  'santaanita.com',
  'hondacenter.com',
  'msg.com',
  'barclayscenter.com',
  'flylax.com',
  'hollywoodburbankairport.com',
  'ocair.com',
  'united.com',
  'cedars-sinai.org',
  'kp.org',
  'kaiserpermanente.org',
  'uclahealth.org',
  'keckmedicine.org',
  'providence.org',
  'memorialcare.org',
  'cityofhope.org',
  'chla.org',
  'hoag.org',
  'choc.org',
  'nyp.org',
  'mountsinai.org',
  'nyulangone.org',
  'mskcc.org',
  'montefiore.org',
  'dineoncampus.com',
  'ralphs.com',
  'vons.com',
  'pavilions.com',
  'albertsons.com',
  'staterbros.com',
  'food4less.com',
  'smartandfinal.com',
  'groceryoutlet.com',
  'gelsons.com',
  'bristolfarms.com',
  'mothersmarket.com',
  'erewhon.com',
  'erewhonmarket.com',
  'aldi.us',
  'samsclub.com',
  'costco.com',
  'traderjoes.com',
  'wholefoodsmarket.com',
  '99ranch.com',
  'hmart.com',
  'mitsuwa.com',
  'tokyocentral.com',
  'northgatemarket.com',
  'vallartasupermarkets.com',
  'elsupermarkets.com',
  'superkingmarkets.com',
  'duanereade.com',
  'keyfood.com',
  'ctownsupermarkets.com',
  'foodbazaar.com',
  'foodtown.com',
  'gristedes.com',
  'mortonwilliams.com',
  'stopandshop.com',
  'shoprite.com',
  'wegmans.com',
  'riteaid.com',
  'dollartree.com',
  'dollargeneral.com',
  'tjmaxx.com',
  'marshalls.com',
  'homegoods.com',
  'homedepot.com',
  'lowes.com',
  'bestbuy.com',
  'petco.com',
  'petsmart.com',
  'ikea.com',
  'lafitness.com',
  'equinox.com',
  'planetfitness.com',
  'goldsgym.com',
  'ymca.org',
  'regmovies.com',
  'amctheatres.com',
  'cinemark.com',
  'harkins.com',
  '7-eleven.com',
  'arco.com',
  'ampm.com',
  'circlek.com',
  'mobil.com',
  'phillips66.com',
  'texaco.com',
  'sunoco.com',
  'lukoil.com',
  'citgo.com',
  'bollamarket.com',
  'sodexo.com',
  'sodexousa.com',
  'aramark.com',
  'eurest.com',
  'eurest-usa.com',
  'restaurantassociates.com',
  'levyrestaurants.com',
  'hmshost.com',
  'otgexp.com',
  'delawarenorth.com',
  'areas.com',
  'hudsongroup.com',
  'ihg.com',
  'wyndhamhotels.com',
  'choicehotels.com',
  'bestwestern.com',
  'fourseasons.com',
  'ritzcarlton.com',
  'loewshotels.com',
  'omnihotels.com',
  'motel6.com',
  'extendedstayamerica.com',
  // Spam scraper directories & SoCal newspaper venue directories caught in LA/OC Overture dry-runs
  'cafesplanet.com',
  'uniquemobileapps.com',
  'chow.com',
  'chowhound.com',
  'whittierdailynews.com',
  'dailybreeze.com',
  'pasadenastarnews.com',
  'presstelegram.com',
  'sgvtribune.com',
  'dailynews.com',
  'ocregister.com',
  'sbsun.com',
  'dailybulletin.com',
  // Discontinued Google Business Profile sites (shut down March 2024)
  'business.site',
  'negocio.site',
  // Multi-subdomain programmatic restaurant scraper farms & MLM/directory leaks caught in eTLD+1 audits
  'edan.io',
  'poi.place',
  'restaurant-facilities.com',
  'placeweb.site',
  'dinehere.us',
  'goodbistros.com',
  'eat24hour.com',
  'eat24hours.com',
  'gastrobars.com',
  '24cafes.com',
  'jany.io',
  'lany.io',
  'keeq.io',
  'slue.io',
  'millionsofcafes.com',
  'favorite-cafes.com',
  'cafes-usa.com',
  'cafe-inspector.com',
  'cafes-guide.com',
  'cafezone.space',
  'riny.top',
  'statigr.am',
  'cafecityguide.website',
  'menutoeat.com',
  'menu11.com',
  'food96.com',
  'food-ts.com',
  'cortera.com',
  'bestcafes.online',
  'top-cafes.com',
  'cafes-nearby.com',
  'cafes-world.com',
  'cafes-city.com',
  'local-cafes.com',
  'gastro-america.com',
  'food-places.com',
  'usdirectory.com',
  'bizyellow.com',
  'magicyellow.com',
  'site.mobi',
  'goherbalife.com',
];

const BARE_ROOT_POS_PORTAL_HOSTS = new Set([
  ...FIRST_PARTY_ORDERING_DOMAINS,
  'order.toasttab.com',
  'online.toasttab.com',
  'order.chownow.com',
  'ordering.chownow.com',
  'order.spoton.com',
  'order.snackpass.co',
]);

// Multi-vendor food-hall directory roots (bare `/` is a venue directory, not a stall menu;
// stall-specific subpaths such as /vendors/... remain crawlable).
const BARE_SHARED_VENUE_ROOT_HOSTS = new Set([
  'farmersmarketla.com',
  'grandcentralmarket.com',
  'grandcentralsquare.com',
]);

export const SPA_LIKELY_DOMAINS = [
  ...FIRST_PARTY_ORDERING_DOMAINS,
  ...LINK_HUB_DOMAINS,
  ...THIRD_PARTY_MARKETPLACE_DOMAINS,
  'wixsite.com',
  'squarespace.com',
  'weebly.com',
  'godaddysites.com',
  'shopify.com',
];

function hostMatchesList(hostname: string, domains: string[]): boolean {
  const lower = hostname.toLowerCase().replace(/^www\./, '');
  return domains.some((d) => lower === d || lower.endsWith(`.${d}`));
}

export function normalizeUrl(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const withScheme = /^https?:\/\//i.test(trimmed)
    ? trimmed
    : `https://${trimmed}`;
  try {
    const u = new URL(withScheme);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    if (!u.hostname || !u.hostname.includes('.')) return null;
    u.hash = '';
    return u.toString();
  } catch {
    return null;
  }
}

export function isRejectedDomain(url: string): boolean {
  try {
    const u = new URL(url);
    const host = u.hostname.toLowerCase().replace(/^www\./, '');
    if (host.endsWith('.gov') || host.endsWith('.edu') || host.endsWith('.top')) {
      return true;
    }
    if (/(?:^|[.-])school\.(org|net|com)$/i.test(host)) return true;
    // International Google domains (e.g. google.com.mx, maps.google.co.uk, google.ca)
    if (/(?:^|\.)google\.(?:com?\.[a-z]{2}|[a-z]{2,3})$/i.test(host)) {
      return true;
    }
    // Bare POS vendor apex/generic-portal root homepages (e.g. https://www.clover.com/,
    // https://order.toasttab.com/) and shared food-hall roots (e.g. https://farmersmarketla.com/)
    // are never an individual restaurant menu; merchant subdomains (demo.square.site/) and
    // stall subpaths (/vendors/...) remain crawlable.
    if (
      (u.pathname === '/' || u.pathname === '') &&
      (BARE_ROOT_POS_PORTAL_HOSTS.has(host) ||
        BARE_SHARED_VENUE_ROOT_HOSTS.has(host))
    ) {
      return true;
    }
    return hostMatchesList(host, REJECTED_JUNK_DOMAINS);
  } catch {
    return true;
  }
}

export function classifyHostSourceType(url: string): HostSourceType {
  try {
    const u = new URL(url);
    if (isRejectedDomain(url)) return 'unknown';
    if (hostMatchesList(u.hostname, FIRST_PARTY_ORDERING_DOMAINS)) {
      return 'first_party_ordering';
    }
    if (hostMatchesList(u.hostname, LINK_HUB_DOMAINS)) {
      return 'link_hub';
    }
    if (hostMatchesList(u.hostname, THIRD_PARTY_MARKETPLACE_DOMAINS)) {
      return 'third_party_marketplace';
    }
    return 'official_site';
  } catch {
    return 'unknown';
  }
}

export function isFirstPartyOrderingUrl(url: string): boolean {
  return classifyHostSourceType(url) === 'first_party_ordering';
}

export function isLinkHubUrl(url: string): boolean {
  return classifyHostSourceType(url) === 'link_hub';
}

/**
 * Only crawl official sites, first-party ordering platforms, and Linktree-style hubs.
 * Third-party marketplaces (DoorDash/UberEats/Grubhub/Yelp/Facebook) are stored
 * as passive fallback_url metadata only (0% yield due to WAF & robots.txt).
 */
export function isCrawlableSourceType(sourceType: HostSourceType | null): boolean {
  return (
    sourceType === 'official_site' ||
    sourceType === 'first_party_ordering' ||
    sourceType === 'link_hub'
  );
}

export function isSpaLikelyUrl(url: string): boolean {
  try {
    const u = new URL(url);
    if (/\.(pdf|png|jpe?g|webp|gif|svg)$/i.test(u.pathname)) return false;
    if (hostMatchesList(u.hostname, SPA_LIKELY_DOMAINS)) return true;
    if (/\/(order|online-order|order-online|ordering)\b/i.test(u.pathname)) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

export function hostPriority(sourceType: HostSourceType): number {
  switch (sourceType) {
    case 'official_site':
      return 4;
    case 'first_party_ordering':
      return 3;
    case 'link_hub':
      return 2;
    case 'third_party_marketplace':
      return 1;
    default:
      return 0;
  }
}
