import { haversineMeters, normalizeText, tokenSimilarity } from '../utils/text.js';

export interface RawSccBusiness {
  business_id?: string;
  name?: string;
  address?: string;
  city?: string;
  state?: string;
  postal_code?: string;
  latitude?: string;
  longitude?: string;
  phone_number?: string;
}

export interface CleanSeedRestaurant {
  external_id: string;
  name: string;
  normalized_name: string;
  address: string;
  city: string;
  postal_code: string;
  lat: number | null;
  lng: number | null;
  phone: string | null;
}

const NON_RESTAURANT_PATTERNS: RegExp[] = [
  /\b7[\s-]?eleven\b/i,
  /\bliquors?\b/i,
  /^(?:shell(?:\s*(?:#\s*\d+|oil|gas|fuel|station|select|food\s*mart|mini\s*mart|service|express|circle\s*k|-\s*.*))?)$|\bshell\s+(?:oil|gas|fuel|station|select|service(?:\s+station)?|food\s*mart|mini\s*mart|#\d+)\b/i,
  /\bchevron\b/i,
  /\bexxon\b/i,
  /\bmobil\b/i,
  /\bvalero\b/i,
  /^(?:arco(?:\s*(?:#\d+|am[\s/]?pm|gas|fuel|station|food\s*mart|mini\s*mart|car\s*wash|service|express|plaza|-\s*.*))?)$|\barco\s+(?:am[\s/]?pm|gas|fuel|station|food\s*mart|mini\s*mart|car\s*wash|#\d+)\b/i,
  /\bampm\b/i,
  /\bextra\s*mile\b/i,
  /\bcircle\s*k\b/i,
  /\bsafeway\b/i,
  /\blucky\s+supermarket\b/i,
  /\btrader\s*joe'?s\b/i,
  /\bwhole\s*foods\s*market\b/i,
  /\bsprouts\s*farmers\b/i,
  /\btarget\b/i,
  /\bwalmart\b/i,
  /\bcostco\b/i,
  /\bwalgreens\b/i,
  /\bcvs\b/i,
  /\brite\s*aid\b/i,
  /\bdollar\s*(tree|general)\b/i,
  /\bgrocery\b/i,
  /\bsupermarket\b/i,
  /\bfood\s*mart\b/i,
  /\bmini\s*mart\b/i,
  /\bconvenience\b/i,
  /\bmarket\s*&\s*liquor\b/i,
  /\bstorage\b/i,
  /\b#sfc[\s-]/i,
  /\bcommissary\b/i,
  /\belementary\s*school\b/i,
  /\bmiddle\s*school\b/i,
  /\bhigh\s*school\b/i,
  /\bunified\s*school\b/i,
  /\bschool\s*district\b/i,
  /\bchild\s*development\b/i,
  /\bday\s*care\b/i,
  /\bpreschool\b/i,
  /\bhospital\b/i,
  /\bmedical\s*center\b/i,
  /\bkaiser\s*permanente\b/i,
  /\bconvalescent\b/i,
  /\bsenior\s*living\b/i,
  /\bassisted\s*living\b/i,
  /\bhotel\s*pantry\b/i,
  /^apple\s*(?:-|cafe\b|cafeteria\b|inc\.?\b|cupertino\b)|\bapple[\s-]+(?:inc\.?\b|park|campus|infinite\s*loop|caffe\s*macs|cafe\s*\d+|cafeteria|catering|dining|kitchen\s*\d+|micro\s*kitchen|corporate|culver\s*city|playa\s*vista|bldg|building|tantau|vallco|wolfe|il\d+|ac\d+)\b/i,
  /\bgoogle\b/i,
  /^meta\s*-|\bmeta[\s-]+(?:campus|bldg|building|cafe|cafeteria|dining|hq|menlo|mpk|burlingame|sf|office|micro\s*kitchen)\b/i,
  /^cisco\s*(?:-|cafe\b|cafeteria\b|dining\b)|\bcisco[\s-]+(?:systems?|bldg|building|campus|cafe|cafeteria|dining|tasman|hq|office|micro\s*kitchen)\b/i,
  /^adobe\s*(?:-|cafe\b|cafeteria\b|dining\b|north\b|south\b|east\b|west\b)|\badobe[\s-]+(?:systems?|inc\.?|towers?|campus|almaden|park(?:\s+ave)?|bldg|building|cafeteria|dining|hq|micro\s*kitchen)\b/i,
  /\bpaypal[\s-]/i,
  /\bebay[\s-]/i,
  /\bcompass\s*group\b/i,
  /\bsodexo\b/i,
  /\baramark\b/i,
  /\bbon\s*appetit\s*at\b/i,
  /\bvending\b/i,
  /\bcar\s*wash\b/i,
  /\bmovie\s*theater\b/i,
  /\bamc\s+theat/i,
  /\bcinemark\b/i,
  /\b(?:baptist|catholic|christian|community|episcopal|evangelical|fellowship|gospel|lutheran|methodist|nazarene|orthodox|pentecostal|presbyterian|adventist|bible|grace|trinity|united|first|saint|st\.?)\s+(?:\w+\s+){0,2}church\b|\bchurch\s+of\b|\bchurch\s*$/i,
  /\b(?:buddhist|hindu|sikh|jain|taoist|masonic|shrine|jewish|baptist|methodist|presbyterian|evangelical|apostolic)\s+temple\b|\btemple\s+(?:emanu[\s-]?el|beth|sholom|shalom|sinai|israel|isaiah|judea|ahavat|mishkan|b'?nai|torah|of\s+god|baptist|church)\b/i,
  /\bknights\s*of\s*columbus\b/i,
  /\bamerican\s*legion\b/i,
  /\belks\s*lodge\b/i,
  /\bbutcher\s*shop\b/i,
  /\bmeat\s*market\b(?!.*(?:bbq|barbecue|churrasco|steakhouse|grill))/i,
  /^(?!.*\b(?:restaurant|cafe|grill|kitchen|patio|bar|bistro|shack|house|diner|seafood|chicken|chips|tacos?|sushi|oyster|crab|lobster|poke|deli|eatery|san\s+pedro|tangaroa|malibu|jon'?s|pescador|the\s+fish\s*market)\b).*\bfish\s*market\b|\b(?:wholesale|live)\s+fish\s*market\b/i,
  /\bproduce\s*market\b/i,
  /\bcatering\s*only\b/i,
  /\bbanquet\s*hall\b/i,
  /\bwholesale\b/i,
  /\bdistributor\b/i,
  /\bwarehouse\b/i,
  /\bfood\s*bank\b/i,
  /\bsoup\s*kitchen\b/i,
  /\bstadium\b(?!\s*(?:brew(?:ing|ery|pub|house)?|pepz|tavern|pizza|pizzeria|sports?\s*bar|bar\s*&?\s*grill|bar|grill|pub|cafe|deli|burger|taco|kitchen|diner|bbq))/i,
  /(?<!\b(?:y|la|de)\s)\barena\b(?!\s*(?:pizza|pizzeria|sports?\s*bar|bar\s*&?\s*grill|bar|grill|pub|cafe|taco|kitchen|mexican|mariscos|seafood|noodle|coffee|restaurant))/i,
  /\bairport\s*lounge\b/i,
  /\bsap\s*center\b/i,
  // Pilot-discovered SCC DEH non-restaurant leakage
  /\blhcf\b/i,
  /\bcare\s*center\b/i,
  /\bhealthcare\b/i,
  /\bskilled\s*nursing\b/i,
  /\bcommunity\s*center\b/i,
  /\bconvention\s*center\b/i,
  /\bmarriott\b/i,
  /\btowne\s*place\s*suites\b/i,
  /\bextended\s*stay\b/i,
  /\bhilton\b/i,
  /\bhyatt\b/i,
  /\bsheraton\b/i,
  /\bhotel\s*(?:&|and)\s*(?:suites|resort|spa|inn|motel|conference)\b|\bhotel\s+(?:pantry|kitchen|banquet|catering|breakfast|lobby|market)\b|\b(?:airport|budget|express|motor)\s+hotel\b|\bhotel\s*$/i,
  /\bgas\b/i,
  /\brotten\s*robbie\b/i,
  /\bmart\b/i,
  /\bfood\s*maxx\b/i,
  /^sprouts(?:\s*(?:#\d+|market|farmers|grocery))?$/i,
  /\bcrate\s*&\s*barrel\b/i,
  /^(?!.*\bpublic\s+school\s+\d{3}\b).*(?<!\bold[\s-])(?<!\bnew[\s-])\bschool\b/i,
  /\bacademy\b/i,
  /\bparish\b/i,
  /\bqueen\s+of\s+apostles\b/i,
  /\bkiosk\b/i,
  /\b6\s+to\s+late\b/i,
  // County-wide SCC tech campuses, universities, clubs & corporate foodservice
  /\bnvidia\b/i,
  /\bintel\b/i,
  /\blinkedin\b/i,
  /\bnetflix\b/i,
  /\bapplied\s*materials\b/i,
  /\blockheed\s*martin\b/i,
  /\bsalesforce\b/i,
  /\bstanford\s*(university|hospital|health|dining|athletics|faculty)\b/i,
  /\bsjsu\b/i,
  /\bsan\s*jose\s*state\b/i,
  /\bsanta\s*clara\s*univ/i,
  /\beurest\b/i,
  /\bguckenheimer\b/i,
  /\bflik\s*(?:international|hospitality|dining|cafe|independent)\b/i,
  /\bcanteen\s*(vending|dining)\b/i,
  /\bcountry\s*club\b/i,
  /\bgolf\s*(club|course|links)\b/i,
  /\bswim\s*club\b/i,
  /\bymca\b/i,
  /\bchild\s*care\b/i,
  /\bchildcare\b/i,
  /\bmontessori\b/i,
  /\bbowling\b(?!\s+green\b)/i,
  /\bmarina\s+(?:harbor|yacht|boat|fuel|dock|slip|berth)\b/i,
  /\bfairgrounds?\b/i,
  /\bshell\s*station\b/i,
  /\bquick\s*stop\b/i,
  /\bquik\s*stop\b/i,
  // Retail stores, gyms, Stanford dorms/dining halls & stadium suites found in county profile
  /\bross\s*dress\s*for\s*less\b/i,
  /\bt\.?j\.?\s*maxx\b/i,
  /\bmarshalls\b/i,
  /\bhomegoods\b/i,
  /\b24\s*hour\s*fitness\b/i,
  /\bplanet\s*fitness\b/i,
  /\bla\s*fitness\b/i,
  /\bequinox\b/i,
  /\bbay\s*club\b/i,
  /\bhome\s*depot\b/i,
  /\blowe'?s\b/i,
  /\bbest\s*buy\b/i,
  /\bpetco\b/i,
  /\bpetsmart\b/i,
  /\bdining\s*hall\b/i,
  /^suites?\b/i,
  /\bconcessions?\b/i,
  /\bballpark\b(?!\s+pizza\b)/i,
  /(?<!coffee\s+dose\s)\bclubhouse\b(?!\s*(?:grille?|bar|cafe|coffee|kitchen|restaurant|tavern|pizza))/i,
  /\bburlington\s*coat\b/i,
  /\b(?:public|county|city|municipal|branch|community|central|memorial|university|college|school|law|medical|research|presidential|state|nypl|brooklyn\s+public|queens\s+public)\s+library\b|\blibrary\s+(?:branch|district|system|center|cafeteria|kiosk|vending|cart)\b/i,
  /\bclub\s*demonstration\b/i,
  /\b2go\s*mso\b/i,
  // Additional Wave 0 canary corporate/campus/stadium/hotel/retail leaks
  /\bbon\s*appetit\b(?!\s*(?:bakery|pizzeria|pizza|bistro|creperie|patisserie)\b)/i,
  /^ba\s*@\s*/i,
  /\bmicro\s*k(?:it|ti)chen\b/i,
  /\b(?:1st|2nd|3rd|4th|5th|6th)\s*floor\s*mk\b/i,
  /\bserving\s*station\b/i,
  /\bprep\s*kitchen\b/i,
  /\bmoffett\s*place\b/i,
  /\bservery\b/i,
  /^c\d{3}\b/i,
  /^ga\s+-\s+|^ga\s*-\s*(?:sec|section|stand|gate|bar|grill|club|suite|level|booth|kiosk|cart|portable|\d)/i,
  /\bshoreline\s*amphitheat/i,
  /\bholiday\s*inn\b/i,
  /\bcomfort\s*inn\b/i,
  /\balo?ft\s+(mountain\s*view|santa\s*clara|sunnyvale|cupertino|san\s*jose)\b/i,
  /\bhayes\s*mansion\b/i,
  /\bdick'?s\s*sporting\b/i,
  /\bstaples\s+the\s+office\b/i,
  /\bcentury\s*\d+\s*theat/i,
  /\bbasis\s*independent\b/i,
  /\bbaptist\s*college\b/i,
  /\bindependent\s*living\b/i,
  /\bhomefirst\b/i,
  /\bcongregation\b(?!\s+ale\s+house\b)/i,
  /\bministries\b/i,
  /\blions\s*club\b/i,
  /\bwhole\s*foods\b/i,
  /\blucky\s*#\d+\b/i,
  /\bcardenas\s*#\d+\b/i,
  /\bsignature\s*flight\b/i,
  /\bpower\s*market\b/i,
  /^(?:(?:union|phillips|conoco|circle\s*k)\s+)?76(?:\s+(?:gas|station|food\s*mart|mini\s*mart|fuel|car\s*wash|service|circle\s*k))?$|\b(?:union|phillips)\s*76\b|(?<!\b(?:pho|cafe|bistro|kitchen|grill|bar|pub|taco|tacos|pizza|pizzeria|noodle|sushi|ramen|banh\s*mi|restaurant|tavern|lounge|bakery|bbq|burger|house|diner|cantina|club|studio|route|bldg|table|eatery|brewery|steakhouse)\s)\b76$/i,
  /\b(?:scu|stanford)\s*benson\b/i,
  /\barbuckle\s*dining\b/i,
  /\brv\s*park\b/i,
  // Overture corporate holding entities & supermarket grab-and-go kiosks caught in SF dry-run
  /\brestaurant\s*group\b/i,
  /\bhospitality\s*group\b/i,
  /\bzenshi\s+handcrafted\s+sushi\b/i,
  // LA County film/TV studio lots & commissaries (never match bare studio/paramount/universal/culver/abc/fox)
  /\bwarner\s*bros\.?\b/i,
  /\bsony\s*(?:pictures|studios?|music|interactive|entertainment)\b/i,
  /\bparamount\s+(?:pictures|studios?|lot|stage)\b/i,
  /\b(?:walt\s+)?disney\s+(?:studios?|animation|imagineering|abc|lot|ranch|grand\s*central|corporate|campus|cafeteria|dining|commissary)\b/i,
  /\babc\s+(?:studios?|broadcast|television|tv\s+center|prospect\s+lot)\b/i,
  /\b(?:20th\s*century\s*(?:fox|studios)|fox\s+(?:studio\s*lot|studios?|lot\s+cafe|television\s+center))\b/i,
  /\buniversal\s+studios?\s+(?:hollywood|lot|backlot|commissary|cafeteria|dining|theme\s+park)\b/i,
  /\b(?:nbc\s*universal|universal\s+pictures)\b/i,
  /\b(?:the\s+)?culver\s+studios?\b/i,
  /\bcbs\s+(?:studio\s+center|studios?|television\s+city|broadcast|radford)\b/i,
  /\bradford\s+studio\s+center\b/i,
  /\btelevision\s+city\s+(?:studios?|cafe|commissary)\b/i,
  /\bsunset\s+(?:bronson|gower|las\s+palmas)\s+studios?\b/i,
  /\braleigh\s+studios?\b/i,
  /\b(?:the\s+)?lot\s+at\s+formosa\b/i,
  /\bdreamworks\s+(?:animation|studios?|campus|cafe|cafeteria|dining)\b/i,
  /\b(?:film|tv|television|motion\s+picture|production)\s+studio\b/i,
  /\bcraft\s+services?\b/i,
  // LA County aerospace, defense & Silicon Beach corporate campuses
  /\bspacex\b/i,
  /\bnorthrop\s*grumman\b/i,
  /\braytheon\b/i,
  /\bboeing\b/i,
  /\b(?:nasa\s+)?(?:jpl|jet\s+propulsion\s+lab(?:oratory)?)\b/i,
  /\baerospace\s+corp(?:oration)?\b/i,
  /\b(?:snap\s+inc\.?|snapchat)\b/i,
  /\briot\s+games\b/i,
  /\bactivision\b/i,
  /\belectronic\s+arts\b/i,
  /\byoutube\s+(?:space|campus|cafe|playa\s+vista)\b/i,
  /\bamazon\s+(?:fresh|go|studios?|mgm\s+studios?|cafe|cafeteria|dining|kitchen|corp|hq|hudson\s*yards)\b/i,
  /\b(?:tiktok|hulu|mattel|directv)\s+(?:cafe|cafeteria|campus|hq|office|culver|santa\s+monica|el\s+segundo)\b/i,
  // Airports (LAX/BUR/LGB/SNA/JFK/LGA/EWR) & airside terminals / concessionaires / lounges
  /\b(?:los\s+angeles\s+international|hollywood\s+burbank|bob\s+hope|long\s+beach|john\s+wayne)\s+airport\b/i,
  /\blax\s+(?:terminal|tbit|gate|concourse|airport|lounge|club|t[1-8]\b)\b/i,
  /(?:\bat\s+|\s[-@]\s*|@\s*)l\.?a\.?x\.?(?:\b|$)/i,
  /(?:\b(?:at|@)\s+|[-–(]\s*)sna\b/i,
  /\b(?:terminal\s+[a-z0-9]\b|concourse\s+[a-z0-9]\b|gate\s+[a-z]?\d+\b|tbit|tom\s+bradley\s+(?:international|terminal))\b/i,
  /\b(?:jfk|lga|laguardia|ewr)(?:[\s,-]+(?:int'?l|international))?(?:[\s,-]+airport)?[\s,-]+(?:terminal|term\.?|concourse|gate|food\s*court)\b/i,
  /\b(?:terminal|term\.?|concourse|gate)\s*[a-z0-9]{0,4}[\s,-]+(?:at\s+)?(?:jfk|lga|laguardia|ewr)\b/i,
  /\b(?:hmshost|delaware\s+north|ssp\s+america|areas\s+usa|paradies\s+lagardere|levy\s+restaurants?|legends\s+(?:hospitality|concessions)|oak\s+view\s+group|duty[\s-]?free)\b/i,
  /\bhudson\s+(?:news|nonstop|booksellers)\b/i,
  /\botg\s*(?:management|exp|experience)\b/i,
  /\b(?:admirals\s+club|delta\s*sky\s*club|centurion\s+lounge|polaris\s+lounge|united\s+club|alaska\s+lounge|star\s+alliance\s+lounge|qantas\s+lounge|capital\s+one\s+lounge|sapphire\s+lounge|plaza\s+premium\s+lounge|primeclass\s+lounge|wingtips\s+lounge|minute\s+suites|air\s+france\s+lounge|british\s+airways\s+lounge|lufthansa\s+lounge|escape\s+lounge|kal\s+lounge)\b/i,
  /\b(?:post[\s-]?security|airside)\b/i,
  // Theme parks & ticketed attractions (LA & OC; preserves Downtown Disney & Mrs. Knott's)
  /\bsix\s+flags\b/i,
  /\bmagic\s+mountain\b/i,
  /\bhurricane\s+harbor\b/i,
  /\b(?:wizarding\s+world|super\s+nintendo\s+world)\b/i,
  /\b(?:la\s+zoo|los\s+angeles\s+zoo|aquarium\s+of\s+the\s+pacific)\b/i,
  /\bdisneyland\b/i,
  /\bdisney\s+california\s+adventure\b/i,
  /\b(?:tomorrowland|fantasyland|frontierland|adventureland|toontown|avengers\s+campus|galaxy'?s\s+edge|pixar\s+pier|new\s+orleans\s+square|critter\s+country|bayou\s+country|buena\s+vista\s+street|grizzly\s+peak|hollywood\s+land|san\s+fransokyo\s+square|cars\s+land|main\s+street,?\s*u\.?s\.?a\.?)\b/i,
  /\b(?:churro|popcorn|pretzel|funnel\s*cake|turkey\s*leg|lemonade|fruit|snack|beverage|dippin'?\s*dots)\s*(?:cart|stand|wagon)\b/i,
  /\bknott'?s\s+(?:berry\s+farm|soak\s+city)\b/i,
  /\bsoak\s+city\b/i,
  /\bwild\s+rivers\b/i,
  // Regional stadiums, arenas, concert venues, racetracks & movie theaters (LA, OC, NYC)
  /\bintuit\s+dome\b/i,
  /\bkia\s+forum\b/i,
  /\bstaples\s+center\b/i,
  /^rose\s+bowl$|\brose\s+bowl\s+(?:stadium|concessions?|club|suite|pavilion|field|golf|aquatics|tailgate)\b/i,
  /\bdodger\s+(?:stadium|dogs?|club|deck|pavilion|plaza)\b/i,
  /\b(?:reserve|loge|field|club|suite|terrace)\s+level\b/i,
  /\b(?:left|right|center)\s+field\s+pavilion\b/i,
  /\b(?:l\.?a\.?|los\s+angeles)\s+memorial\s+coliseum\b/i,
  /\bdignity\s+health\s+sports\s+park\b/i,
  /\bhollywood\s+bowl\b/i,
  /\b(?:greek|peacock|microsoft|nokia|dolby|pantages|tcl\s+chinese)\s+theat(?:re|er)\b/i,
  /\bshrine\s+auditorium\b/i,
  /\bsanta\s+anita\s+park\b/i,
  /\bfairplex\b/i,
  /\bangel\s+stadium\b/i,
  /\bhonda\s+center\b/i,
  /\b(?:pacific|fivepoint)\s+amphitheat/i,
  /\bcity\s+national\s+grove\b/i,
  /\bsegerstrom\s+(?:center|hall)\b/i,
  /\bmadison\s+square\s+garden\b/i,
  /\bciti\s*field\b/i,
  /\bbarclays\s*center\b/i,
  /\b(?:arthur\s+ashe|usta\s+billie\s+jean)\b/i,
  /\bsection\s+\d{2,3}\b/i,
  /\b(?:regal\s+(?:cinemas?|edwards|la\s+live|theat)|edwards\s+(?:cinemas?|theat|\d+\s+(?:cinemas?|theat))|laemmle|harkins\s+theat|regency\s+theat|ipic\s+theat|pacific\s+theat)\b/i,
  // Universities & campus dining (LA, OC, NYC)
  /\bucla\s+(?:dining|health|medical|hospital|student|union|catering|athletics|housing|cafe|cafeteria|coffee|commons|store|faculty)\b/i,
  /\b(?:bruin\s+plate|de\s+neve\s+dining|epicuria\s+at\s+covel|feast\s+at\s+rieber|ackerman\s+union|kerckhoff\s+coffee)\b/i,
  /\busc\s+(?:dining|hospitality|university|campus|student|union|village\s+dining|keck|medical|health|athletics|faculty|cafe|cafeteria)\b/i,
  /\buniversity\s+of\s+southern\s+california\b/i,
  /\b(?:parkside\s+dining|trojan\s+grounds|everybody'?s\s+kitchen)\b/i,
  /\bcaltech\b/i,
  /\b(?:csun|csulb|csula|csudh|cal\s+state\s+(?:la|northridge|long\s+beach|dominguez\s+hills)|cal\s+poly\s+pomona)\b/i,
  /\b(?:loyola\s+marymount|pepperdine\s+university|occidental\s+college|claremont\s+(?:mckenna|colleges)|pomona\s+college|harvey\s+mudd|scripps\s+college|pitzer\s+college)\b/i,
  /\b(?:santa\s+monica\s+college|pasadena\s+city\s+college|los\s+angeles\s+city\s+college|el\s+camino\s+college|glendale\s+community\s+college|mt\.?\s*sac)\b/i,
  /\b(?:uc\s*irvine|uci)\s*(?:dining|student\s*center|food\s*court|medical|health|campus|commons|cafeteria)\b/i,
  /\banteatery\b/i,
  /\b(?:brandywine|pippin)\s+commons\b/i,
  /\bzot[\s-]*n[\s-]*go\b/i,
  /\b(?:csuf|cal\s*state\s*fullerton|csu\s*fullerton|titan\s+student\s+union)\b/i,
  /\bchapman\s+univ(?:ersity)?\b/i,
  /\bargyros\s+forum\b/i,
  /\bchartwells\b/i,
  /\b(?:nyu|new\s+york\s+university)\s+(?:dining|eats|cafeteria|cafe|market|commons|palladium|weinstein|kimmel|lipton|third\s+north|downstein|upstein|food\s*court|stern|bobst|tandon)\b/i,
  /\bcolumbia\s+(?:university|univ\.?)\s*(?:dining|cafeteria|cafe|commons|faculty\s+house|john\s+jay|ferris\s+booth)?\b|\bcolumbia\s+dining\b/i,
  /\bcuny\b/i,
  /^(?:p\.?s\.?|i\.?s\.?|m\.?s\.?|j\.?h\.?s\.?|h\.?s\.?)\s*#?\d{1,3}\b/i,
  /\b(?:student\s+(?:union|center|dining|cafeteria|commons)|campus\s+(?:dining|cafeteria|commons|food\s*court)|(?:college|university)\s+(?:cafeteria|dining|food\s*court|commons|student\s*(?:center|union))|dining\s+commons|residential\s+dining|faculty\s+club)\b/i,
  // Hospitals & medical centers (LA, OC, NYC)
  /\bcedars[\s-]*sinai\b/i,
  /\bkaiser\s+(?:permanente|medical|hospital|health|cafeteria|cafe|sunset|west\s+la|baldwin|woodland|panorama|downey|south\s+bay|harbor)\b/i,
  /\bkaiser\b(?:\s+[a-z]+){0,2}\s+(?:hospital|medical|health|clinic|cafeteria|cafe)\b/i,
  /\b(?:ronald\s+reagan\s+ucla|keck\s+(?:medicine|hospital|medical)|city\s+of\s+hope|providence\s+(?:health|(?:saint|st\.?)\s+(?:john'?s|joseph|jude|tarzana|holy\s+cross|little\s+company)|mission|medical)|huntington\s+health|memorialcare|torrance\s+memorial|lac\+usc|olive\s+view|rancho\s+los\s+amigos|va\s+(?:greater\s+los\s+angeles|medical|hospital))\b/i,
  /\bhoag\s*(?:hospital|memorial|health|medical|cafe|cafeteria|pavilion|clinic|cancer|orthopedic)\b/i,
  /\bchoc\s*(?:hospital|children'?s|health|cafe|cafeteria|medical|clinic)\b/i,
  /\bmorrison\s+(?:healthcare|living|food)\b/i,
  /\b(?:new\s*york[\s-]?presbyterian|weill\s*cornell(?:\s+medicine)?|mount\s*sinai|nyu\s*langone|memorial\s*sloan[\s-]?kettering|sloan[\s-]?kettering|mskcc|northwell\s*health|montefiore)\b/i,
  /\bnursing\s+(?:home|center|facility|rehab)\b/i,
  /\b(?:health\s+center|surgery\s+center|cancer\s+center|rehab(?:ilitation)?\s+center|urgent\s+care|medical\s+plaza\s+cafe|(?:hospital|medical|clinic|school|campus|employee|staff|corporate|county|civic|courthouse|jail|prison|church|museum)\s+cafeteria)\b/i,
  // OC & NYC corporate campuses & contract foodservice
  /\bblizzard\s+entertainment\b/i,
  /\bbroadcom\b/i,
  /\bedwards\s+lifesciences\b/i,
  /\bwestern\s+digital\b/i,
  /\bmasimo\b/i,
  /\banduril\b/i,
  /\b(?:allergan|abbvie|experian|pimco|ingram\s+micro|corelogic)\b/i,
  /\bpacific\s+life\b/i,
  /\b(?:oakley|hyundai|kia|mazda|rivian)\s+(?:motor|motors|hq|headquarters|campus|cafe|cafeteria|dining)\b/i,
  /\b(?:corporate|employee)\s+(?:cafe|cafeteria|dining|kitchen|lounge|catering|headquarters|hq)\b/i,
  /\brestaurant\s+associates\b/i,
  /\b(?:culinart|lackmann\s+culinary|nexdine|sodexomagic|elior)\b/i,
  /\bgoldman\s*sachs\b/i,
  /\bj\.?p\.?\s*morgan\b/i,
  /\bmorgan\s*stanley\b/i,
  /\bciti(?:group|bank)\b/i,
  /\bbank\s+of\s+america\b/i,
  /\bbloomberg\s*(?:l\.?p\.?|tower|pantry|cafe|cafeteria|dining|kitchen|bistro)\b/i,
  /\bblackrock\b/i,
  /\bconde\s*nast\b/i,
  /\b(?:wells\s*fargo|deutsche\s*bank)\b/i,
  /\b(?:deloitte|pwc|pricewaterhouse|kpmg|mckinsey)\s*(?:cafe|cafeteria|dining|kitchen|pantry)\b/i,
  /\b(?:food\s*group|group\s*hospitality)\b/i,
  // Regional supermarkets, in-store sushi kiosks, bodega-smoke shops, East Coast gas, gyms, hotel brands & corporate shells
  /\b(?:ralphs|albertsons|pavilions|stater\s*bros\.?|food\s*4\s*less|smart\s*&\s*final|grocery\s*outlet|superior\s*grocers|gelson'?s|bristol\s*farms|lazy\s+acres|erewhon|mother'?s\s*market|aldi|lidl)\b/i,
  /\bvons\b(?!\s+(?:korean\s+)?(?:fried\s+)?chicken\b)/i,
  /\bsam'?s\s+club\b/i,
  /^(?!.*\bmercado\s+gonzalez\b).*\b(?:super\s+king|northgate(?:\s+gonzalez)?|99\s+ranch)\s+market\b/i,
  /\bvallarta\s+supermarkets?\b/i,
  /^el\s+super(?:\s*(?:#\d+|market|supermarket|grocery))?$/i,
  /\b(?:mitsuwa|marukai|nijiya|tokyo\s+central)\s+marketplace\b/i,
  /\b(?:snowfox|afc|hissho|kikka|genji)\s+sushi\b/i,
  /\bduane\s*reade\b/i,
  /\b(?:smoke\s*shop|vape\s*shop|head\s*shop|tobacco\s*(?:shop|store|outlet)|smoke\s*&\s*vape|vape\s*&\s*smoke|exotic\s*smoke|cannabis\s*dispensary|marijuana\s*dispensary)\b/i,
  /\bmini[\s-]?market\b/i,
  /\bdeli\s*(?:&|and|\/|\+)?\s*(?:smoke|vape|tobacco|candy|news|lottery|lotto|convenience|bodega)\b/i,
  /\b(?:smoke|vape|tobacco|candy|news|lottery|lotto|convenience|bodega)\s*(?:&|and|\/|\+)?\s*deli\b/i,
  /\bnewsstand\b/i,
  /\bfamily\s*dollar\b/i,
  /\bfive\s*below\b/i,
  /\b(?:key\s*food|c[\s-]?town|fine\s*fare|food\s*bazaar|foodtown|gristedes|morton\s*williams|fairway\s*market|stop\s*(?:&|and)\s*shop|shop[\s-]?rite|wegmans|met\s*(?:fresh|food\s*markets?)|ideal\s*food\s*basket|compare\s*foods?|western\s*beef|h[\s-]?mart|patel\s*brothers|bolla\s*market|quick\s*chek)\b/i,
  /\b(?:sunoco|speedway|lukoil|citgo)\b/i,
  /\b(?:gold'?s\s+gym|crunch\s+fitness|orangetheory|soulcycle|barry'?s\s+bootcamp)\b/i,
  /\b(?:motel\s+6|super\s*8\s+(?:motel|inn|hotel|by\s+wyndham)|days\s+inn|hampton\s+inn|fairfield\s+inn|courtyard\s+by(?:\s+marriott)?|residence\s+inn|springhill\s+suites|homewood\s+suites|embassy\s+suites|doubletree|westin|la\s+quinta\s+(?:inn|suites|hotel|by\s+wyndham)|best\s+western|crowne\s+plaza|radisson|wyndham|red\s+roof\s+inn)\b/i,
  /\b(?:ventures|investments|enterprises|management|partners)\s*,?\s*(?:llc|l\.l\.c\.?|inc\.?|corp\.?|lp|l\.p\.?)\b/i,
];

/**
 * Top ~30 highest-frequency national fast-food & coffee chains excluded by default
 * so crawl/Bedrock budget focuses on local/independent & regional spots.
 * Intentionally KEEPS regional/iconic chains (In-N-Out, Porto's, Zankou, King Taco,
 * Togo's, Round Table, Mountain Mike's, Pizza My Heart, 85°C, Paris Baguette, Din Tai Fung,
 * Meet Fresh, L&L, Shake Shack, Xi'an Famous Foods, Halal Guys, Joe's Pizza, Los Tacos No. 1, boba chains).
 */
const NATIONAL_CHAIN_PATTERNS: RegExp[] = [
  /\bstarbuck'?s\b/i,
  /\bsubway\b(?!\s+(?:inn|diner|pizzeria|pizza|bagels?|bakery|tacos?|sushi|ramen|thai|chinese|halal)\b)/i,
  /\bmcdonald'?s\b/i,
  /\btaco\s*bell\b/i,
  /\bjack\s*in\s*the\s*box\b/i,
  /\bburger\s*king\b/i,
  /\bwendy'?s\b/i,
  /\b(kfc|kentucky\s*fried\s*chicken)\b/i,
  /\bcarl'?s\s*jr\b/i,
  /\bpanda\s*express\b/i,
  /^chipotle(?!\s+(?:tacos?|taqueria|burrito|kitchen|cantina|house)\b)\b|\bchipotle\s+mexican\s*grill\b/i,
  /\bdomino'?s\b/i,
  /\bpizza\s*hut\b/i,
  /\bpapa\s*john'?s\b/i,
  /\blittle\s*caesars?\b/i,
  /\bwingstop\b/i,
  /\bdunkin'?\b/i,
  /\bpeet'?s\s*coffee\b/i,
  /\bjamba(\s*juice)?\b/i,
  /\bbaskin[\s-]*robbins\b/i,
  /\bdairy\s*queen\b/i,
  /\bpopeye'?s\b/i,
  /\bchick[\s-]*fil[\s-]*a\b/i,
  /\bpanera(?:\s*bread)?\b/i,
  /\bdenny'?s\b/i,
  /\bihop\b/i,
  /\barby'?s\b/i,
  /\bdel\s*taco\b/i,
  /\bfive\s*guys\b/i,
  /\bjersey\s*mike'?s\b/i,
  /\bjimmy\s*john'?s\b/i,
  /\bkrispy\s*kreme\b/i,
  /\bcold\s*stone\b/i,
  /\bsee'?s\s*candies\b/i,
  /\bauntie\s*anne'?s\b/i,
  /\bcinnabon\b/i,
  /\btim\s*hortons?\b/i,
  /\bsonic\s*drive[\s-]?in\b/i,
];

const STANFORD_GREEK_OR_DORM_RE =
  /\b(alpha|beta|gamma|delta|epsilon|zeta|eta|theta|iota|kappa|lambda|mu|nu|xi|omicron|pi|rho|sigma|tau|upsilon|phi|chi|psi|omega|muwekma|slavianski|storey|lomita|jerry|zap|branner|wilbur|stern|florence\s*moore|lagunita|robles?|toyon|mirrielees|escondido\s*village)\b/i;

const VALID_SCC_CITIES = new Set([
  'ALVISO',
  'CAMPBELL',
  'COYOTE',
  'CUPERTINO',
  'GILROY',
  'LOS ALTOS',
  'LOS ALTOS HILLS',
  'LOS GATOS',
  'MILPITAS',
  'MONTE SERENO',
  'MORGAN HILL',
  'MOUNTAIN VIEW',
  'PALO ALTO',
  'SAN JOSE',
  'SAN MARTIN',
  'SANTA CLARA',
  'SARATOGA',
  'STANFORD',
  'SUNNYVALE',
]);

/**
 * All 34 incorporated Orange County cities plus unincorporated OC communities/CDPs
 * and coastal/postal neighborhoods appearing in Overture `addresses[1].locality`.
 */
export const VALID_ORANGE_COUNTY_CITIES = new Set([
  // 34 incorporated cities
  'ALISO VIEJO',
  'ANAHEIM',
  'BREA',
  'BUENA PARK',
  'COSTA MESA',
  'CYPRESS',
  'DANA POINT',
  'FOUNTAIN VALLEY',
  'FULLERTON',
  'GARDEN GROVE',
  'HUNTINGTON BEACH',
  'IRVINE',
  'LA HABRA',
  'LA PALMA',
  'LAGUNA BEACH',
  'LAGUNA HILLS',
  'LAGUNA NIGUEL',
  'LAGUNA WOODS',
  'LAKE FOREST',
  'LOS ALAMITOS',
  'MISSION VIEJO',
  'NEWPORT BEACH',
  'ORANGE',
  'PLACENTIA',
  'RANCHO SANTA MARGARITA',
  'SAN CLEMENTE',
  'SAN JUAN CAPISTRANO',
  'SANTA ANA',
  'SEAL BEACH',
  'STANTON',
  'TUSTIN',
  'VILLA PARK',
  'WESTMINSTER',
  'YORBA LINDA',
  // Unincorporated OC communities, CDPs & postal neighborhoods
  'ANAHEIM HILLS',
  'ATWOOD',
  'BALBOA',
  'BALBOA ISLAND',
  'CAPISTRANO BEACH',
  'CORONA DEL MAR',
  'COTO DE CAZA',
  'COWAN HEIGHTS',
  'CRYSTAL COVE',
  'DOVE CANYON',
  'EAST IRVINE',
  'EL MODENA',
  'EL TORO',
  'EMERALD BAY',
  'FOOTHILL RANCH',
  'LADERA RANCH',
  'LAS FLORES',
  'LEMON HEIGHTS',
  'MIDWAY CITY',
  'MODJESKA',
  'MODJESKA CANYON',
  'MONARCH BEACH',
  'NEWPORT COAST',
  'NORTH TUSTIN',
  'OLIVE',
  'ORANGE PARK ACRES',
  'PORTOLA HILLS',
  'RANCHO MISSION VIEJO',
  'ROBINSON RANCH',
  'ROSSMOOR',
  'SANTA ANA HEIGHTS',
  'SILVERADO',
  'SILVERADO CANYON',
  'SOUTH LAGUNA',
  'SUNSET BEACH',
  'SURFSIDE',
  'TRABUCO CANYON',
  'WAGON WHEEL',
]);

export function normalizeCityName(
  raw: string | undefined,
  defaultCity = 'SAN JOSE',
): string {
  const trimmed = (raw ?? '').trim();
  const upper = (trimmed || defaultCity)
    .toUpperCase()
    .replace(/\s+/g, ' ')
    .replace(/,?\s+(?:CA|NY)$/, '');
  if (upper === 'MOUNTIAN VIEW' || upper === 'MTN VIEW' || upper === 'MT VIEW') {
    return 'MOUNTAIN VIEW';
  }
  if (
    upper === 'SF' ||
    upper === 'SAN FRANCSICO' ||
    upper === 'SAN FRANCISO'
  ) {
    return 'SAN FRANCISCO';
  }
  // LA County aliases
  if (
    upper === 'LA' ||
    upper === 'L.A.' ||
    upper === 'DTLA' ||
    upper === 'DOWNTOWN LOS ANGELES' ||
    upper === 'LOS ANGELES COUNTY' ||
    upper === 'LOS ÁNGELES' ||
    upper === 'LOS ANGLES' ||
    upper === 'LOS ANGELE' ||
    upper === '로스앤젤레스' ||
    upper === 'ロサンゼルス'
  ) {
    return 'LOS ANGELES';
  }
  if (upper === 'WEHO' || upper === 'W HOLLYWOOD' || upper === 'W. HOLLYWOOD') {
    return 'WEST HOLLYWOOD';
  }
  if (upper === 'NOHO' || upper === 'N HOLLYWOOD' || upper === 'N. HOLLYWOOD') {
    return 'NORTH HOLLYWOOD';
  }
  if (upper === 'MARINA DEL RAY') {
    return 'MARINA DEL REY';
  }
  if (upper === 'LA CAÑADA FLINTRIDGE' || upper === 'LA CANADA') {
    return 'LA CANADA FLINTRIDGE';
  }
  if (upper === '阿罕布拉') return 'ALHAMBRA';
  if (upper === 'ROWLAND HGHTS') return 'ROWLAND HEIGHTS';
  if (upper === 'S PASADENA') return 'SOUTH PASADENA';
  if (upper === 'S EL MONTE') return 'SOUTH EL MONTE';
  if (upper === 'CITY OF COMMERCE') return 'COMMERCE';
  if (upper === 'INDUSTRY' || upper === 'CITY INDUSTRY') return 'CITY OF INDUSTRY';
  if (upper === 'WOODLAND HLS') return 'WOODLAND HILLS';
  if (upper === 'SHEMAN OAKS') return 'SHERMAN OAKS';
  if (upper === 'GLEDORA') return 'GLENDORA';
  if (upper === 'LA CRESENTA') return 'LA CRESCENTA';
  if (upper === 'RANCHO-PALOS-VERDES') return 'RANCHO PALOS VERDES';
  // Orange County aliases
  if (upper === 'HUNTINGTON BCH' || upper === 'HUNTINGTN BCH') {
    return 'HUNTINGTON BEACH';
  }
  if (upper === 'NEWPORT BCH') return 'NEWPORT BEACH';
  if (upper === 'LAGUNA BCH') return 'LAGUNA BEACH';
  if (upper === 'SEAL BCH') return 'SEAL BEACH';
  if (upper === 'FOUNTAIN VLY') return 'FOUNTAIN VALLEY';
  if (upper === 'SAN JUAN CAPO') return 'SAN JUAN CAPISTRANO';
  if (upper === 'CORONA DL MAR') return 'CORONA DEL MAR';
  if (upper === 'EAST ANAHEIM') return 'ANAHEIM';
  if (upper === 'FULLERTOON') return 'FULLERTON';
  if (upper === '어바인') return 'IRVINE';
  if (upper === 'RANCHO STA MARGARITA' || upper === 'RSM') {
    return 'RANCHO SANTA MARGARITA';
  }
  // NYC aliases
  if (upper === 'NYC' || upper === 'NEW YORK CITY' || upper === 'MANHATTAN') {
    return 'NEW YORK';
  }
  if (upper === 'THE BRONX') {
    return 'BRONX';
  }
  if (upper === 'BKLYN') {
    return 'BROOKLYN';
  }
  if (upper === 'LIC') {
    return 'LONG ISLAND CITY';
  }
  return upper;
}

/**
 * Checks whether a 5-digit ZIP belongs to Santa Clara County (filters out-of-county
 * commissaries/caterers registered in NYC/LA/Livermore/Hollister or 4-digit typos).
 */
export function isSantaClaraCountyZip(zip: string): boolean {
  if (!/^\d{5}$/.test(zip)) return false;
  const n = Number(zip);
  if (n === 94022 || n === 94024 || n === 94028 || n === 94035) return true;
  if (n >= 94039 && n <= 94043) return true;
  if (n >= 94085 && n <= 94089) return true;
  if (n >= 94301 && n <= 94309) return true;
  if (n === 95002 || n === 95008 || n === 95009 || n === 95011) return true;
  if (n >= 95013 && n <= 95015) return true;
  if (n === 95020 || n === 95021 || n === 95026) return true;
  if (n >= 95030 && n <= 95038) return true;
  if (n === 95042 || n === 95044 || n === 95046) return true;
  if (n >= 95050 && n <= 95056) return true;
  if (n === 95070 || n === 95071) return true;
  if (n >= 95101 && n <= 95196) return true;
  return false;
}

/**
 * Checks whether a 5-digit ZIP belongs to Orange County (excludes neighboring LA County
 * 90601-90610/90638/90650/90670/90701-90716/908xx and Riverside County Corona/Norco 92860/92877-92883).
 */
export function isOrangeCountyZip(zip: string): boolean {
  if (!/^\d{5}$/.test(zip)) return false;
  const n = Number(zip);
  // Buena Park, La Palma, Cypress, La Habra, Stanton
  if (n >= 90620 && n <= 90624) return true;
  if (n >= 90630 && n <= 90633) return true;
  if (n === 90680) return true;
  // Los Alamitos / Rossmoor, Seal Beach, Sunset Beach, Surfside
  if (n === 90720 || n === 90721) return true;
  if (n === 90740 || n === 90742 || n === 90743) return true;
  // South, Central & Coastal Orange County
  if (n >= 92602 && n <= 92699) return true;
  if (n >= 92701 && n <= 92799) return true;
  // North Orange County (Anaheim, Brea, Fullerton, Garden Grove, Orange, Placentia, Yorba Linda)
  // Explicitly excludes 92860 (Norco) and 92877-92883 (Corona, Riverside County)
  if (n >= 92801 && n <= 92859) return true;
  if (n >= 92861 && n <= 92871) return true;
  if (n >= 92885 && n <= 92887) return true;
  if (n === 92899) return true;
  return false;
}

function normalizeFilterName(name: string): string {
  return name
    .trim()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .normalize('NFC')
    .replace(/[\u2018\u2019\u02BC]/g, "'")
    .replace(/[\u2010-\u2015\u2212]/g, '-');
}

/**
 * Returns true if the facility matches one of the top ~30 national QSR/coffee chains
 * excluded by default to preserve crawl/Bedrock budget for independent & regional spots.
 */
export function isNationalFastFoodChain(name: string): boolean {
  const normalized = normalizeFilterName(name);
  if (!normalized) return false;
  return NATIONAL_CHAIN_PATTERNS.some((p) => p.test(normalized));
}

/**
 * Returns true if the facility name looks like a non-restaurant
 * (convenience store, liquor store, school, hospital, storage/commissary, corporate cafe,
 * retail store, gym, Stanford dorm/frat, stadium suite, etc.).
 */
export function isNonRestaurantName(name: string, city?: string): boolean {
  const trimmed = name.trim();
  if (trimmed.length < 2) return true;
  const normalized = normalizeFilterName(trimmed);
  for (const pattern of NON_RESTAURANT_PATTERNS) {
    if (pattern.test(normalized)) return true;
  }
  if (
    city &&
    normalizeCityName(city, '') === 'STANFORD' &&
    (STANFORD_GREEK_OR_DORM_RE.test(normalized) || /^st[\s-]/i.test(normalized))
  ) {
    return true;
  }
  return false;
}

export function cleanPostalCode(raw: string | undefined): string {
  if (!raw) return '';
  const match = raw.trim().match(/^(\d{5})/);
  return match ? match[1] : raw.trim();
}

export function parseCoord(raw: string | undefined): number | null {
  if (!raw) return null;
  const n = Number(raw);
  return Number.isFinite(n) && n !== 0 ? n : null;
}

const DEDUPE_GRID_DEG = 0.002; // ~220m lat / ~175m lon at Bay Area latitude

function dedupeCellKey(latIdx: number, lngIdx: number): string {
  return `${latIdx}:${lngIdx}`;
}

export interface DedupeOptions<T extends CleanSeedRestaurant> {
  /** Comparator applied before deduplicating; earlier entries win on collision. */
  sortBeforeDedupe?: (a: T, b: T) => number;
  /** Optional extra duplicate predicate for two records already within 75m / same address (e.g. matching official URL for DBA vs LLC). */
  isExtraDuplicate?: (existing: T, candidate: T) => boolean;
  /** Optional custom merge hook when a duplicate is collapsed into an existing winner. */
  mergeIntoExisting?: (existing: T, duplicate: T) => void;
}

/**
 * Universal O(N) spatial + address 75m deduplicator shared by SCC DEH and Overture seeds.
 * Uses a 0.002-degree spatial grid (checking 3x3 neighbor cells) so duplicates across ZIP
 * boundaries or with missing postal codes are still reliably merged.
 */
export function dedupeCleanRestaurants75m<T extends CleanSeedRestaurant>(
  candidates: T[],
  options: DedupeOptions<T> = {},
): {
  accepted: T[];
  dedupedCount: number;
} {
  const ordered = [...candidates].sort(
    options.sortBeforeDedupe ??
      ((a, b) => a.external_id.localeCompare(b.external_id)),
  );

  interface Entry {
    record: T;
    normAddr: string;
  }

  const accepted: T[] = [];
  const byGrid = new Map<string, Entry[]>();
  const byAddr = new Map<string, Entry[]>();
  let dedupedCount = 0;

  for (const cand of ordered) {
    const candAddr = normalizeText(cand.address);
    const nearby = new Set<Entry>();

    if (cand.lat !== null && cand.lng !== null) {
      const baseLat = Math.floor(cand.lat / DEDUPE_GRID_DEG);
      const baseLng = Math.floor(cand.lng / DEDUPE_GRID_DEG);
      for (let dLat = -1; dLat <= 1; dLat++) {
        for (let dLng = -1; dLng <= 1; dLng++) {
          const cell = byGrid.get(dedupeCellKey(baseLat + dLat, baseLng + dLng));
          if (cell) {
            for (const e of cell) nearby.add(e);
          }
        }
      }
    }

    if (candAddr.length > 0) {
      const addrBucket = byAddr.get(`${cand.postal_code || '__no_zip__'}::${candAddr}`);
      if (addrBucket) {
        for (const e of addrBucket) nearby.add(e);
      }
    }

    let isDuplicate = false;

    for (const entry of nearby) {
      const existing = entry.record;
      const closeByGeo =
        cand.lat !== null &&
        cand.lng !== null &&
        existing.lat !== null &&
        existing.lng !== null &&
        Math.abs(cand.lat - existing.lat) <= 0.001 &&
        Math.abs(cand.lng - existing.lng) <= 0.001 &&
        haversineMeters(cand.lat, cand.lng, existing.lat, existing.lng) <= 75;

      const sameAddress = candAddr.length > 0 && candAddr === entry.normAddr;

      if (!closeByGeo && !sameAddress) continue;

      const sim = tokenSimilarity(cand.name, existing.name);
      const minLen = Math.min(
        existing.normalized_name.length,
        cand.normalized_name.length,
      );
      const prefixOverlap =
        existing.normalized_name.length > 0 &&
        cand.normalized_name.length > 0 &&
        (existing.normalized_name === cand.normalized_name ||
          (minLen >= 5 &&
            (existing.normalized_name.startsWith(`${cand.normalized_name} `) ||
              cand.normalized_name.startsWith(`${existing.normalized_name} `))));

      if (
        sim >= 0.6 ||
        prefixOverlap ||
        Boolean(options.isExtraDuplicate?.(existing, cand))
      ) {
        isDuplicate = true;
        // Preserve phone/address/postal/coords on the kept record if missing
        if (!existing.phone && cand.phone) existing.phone = cand.phone;
        if (!existing.address && cand.address) existing.address = cand.address;
        if (!existing.postal_code && cand.postal_code) {
          existing.postal_code = cand.postal_code;
        }
        if (existing.lat === null && cand.lat !== null) {
          existing.lat = cand.lat;
          existing.lng = cand.lng;
        }
        options.mergeIntoExisting?.(existing, cand);
        break;
      }
    }

    if (isDuplicate) {
      dedupedCount++;
    } else {
      const entry: Entry = { record: cand, normAddr: candAddr };
      accepted.push(cand);
      if (cand.lat !== null && cand.lng !== null) {
        const key = dedupeCellKey(
          Math.floor(cand.lat / DEDUPE_GRID_DEG),
          Math.floor(cand.lng / DEDUPE_GRID_DEG),
        );
        let cell = byGrid.get(key);
        if (!cell) {
          cell = [];
          byGrid.set(key, cell);
        }
        cell.push(entry);
      }
      if (candAddr.length > 0) {
        const aKey = `${cand.postal_code || '__no_zip__'}::${candAddr}`;
        let bucket = byAddr.get(aKey);
        if (!bucket) {
          bucket = [];
          byAddr.set(aKey, bucket);
        }
        bucket.push(entry);
      }
    }
  }

  return { accepted, dedupedCount };
}

export interface FilterSccOptions {
  /** Keep top ~30 national fast-food/coffee chains (default: false — exclude them). */
  includeNationalChains?: boolean;
  /** Enforce Santa Clara County ZIP/city boundaries (default: true). */
  enforceSccGeography?: boolean;
}

/**
 * Normalize raw SCC DEH rows, remove non-restaurants (and by default top ~30 national
 * QSR/coffee chains + out-of-county ZIPs), and collapse duplicate permits at the same address
 * (normalized name overlap + <= 75m proximity).
 */
export function filterAndDedupeSccRecords(
  rows: RawSccBusiness[],
  options: FilterSccOptions = {},
): {
  accepted: CleanSeedRestaurant[];
  filteredOutCount: number;
  nationalChainsExcluded: number;
  dedupedCount: number;
} {
  const includeNationalChains = options.includeNationalChains ?? false;
  const enforceSccGeography = options.enforceSccGeography ?? true;
  let filteredOutCount = 0;
  let nationalChainsExcluded = 0;
  const candidates: CleanSeedRestaurant[] = [];

  for (const r of rows) {
    const id = r.business_id?.trim();
    const name = r.name?.trim();
    if (!id || !name) {
      filteredOutCount++;
      continue;
    }
    const city = normalizeCityName(r.city);
    const postalCode = cleanPostalCode(r.postal_code);

    if (enforceSccGeography) {
      if (postalCode) {
        if (!isSantaClaraCountyZip(postalCode)) {
          filteredOutCount++;
          continue;
        }
      } else if (!VALID_SCC_CITIES.has(city)) {
        filteredOutCount++;
        continue;
      }
      if (city && !VALID_SCC_CITIES.has(city)) {
        filteredOutCount++;
        continue;
      }
    }

    if (isNonRestaurantName(name, city)) {
      filteredOutCount++;
      continue;
    }

    if (!includeNationalChains && isNationalFastFoodChain(name)) {
      nationalChainsExcluded++;
      filteredOutCount++;
      continue;
    }

    candidates.push({
      external_id: id,
      name,
      normalized_name: normalizeText(name),
      address: (r.address ?? '').trim(),
      city,
      postal_code: postalCode,
      lat: parseCoord(r.latitude),
      lng: parseCoord(r.longitude),
      phone: r.phone_number?.trim() || null,
    });
  }

  const { accepted, dedupedCount } = dedupeCleanRestaurants75m(candidates);
  return { accepted, filteredOutCount, nationalChainsExcluded, dedupedCount };
}

/**
 * Deterministic hash-based shuffle + equal stratified sampling across ZIP groups.
 */
export function deterministicHashScore(seed: string, key: string): number {
  let h = 2166136261;
  const input = `${seed}:${key}`;
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

export interface ZipGroupSpec {
  label: string;
  zips: string[];
  targetCount: number;
}

export const PILOT_ZIP_GROUPS: ZipGroupSpec[] = [
  { label: '95122', zips: ['95122'], targetCount: 38 },
  { label: '95112/95113', zips: ['95112', '95113'], targetCount: 38 },
  { label: '95128', zips: ['95128'], targetCount: 37 },
  { label: '95129', zips: ['95129'], targetCount: 37 },
];

export function sampleStratifiedPilot(
  restaurants: CleanSeedRestaurant[],
  groups: ZipGroupSpec[] = PILOT_ZIP_GROUPS,
  seed = 'sj-pilot-v1',
): CleanSeedRestaurant[] {
  const picked: CleanSeedRestaurant[] = [];

  for (const group of groups) {
    const zipSet = new Set(group.zips);
    const inGroup = restaurants
      .filter((r) => zipSet.has(r.postal_code))
      .sort(
        (a, b) =>
          deterministicHashScore(seed, a.external_id) -
          deterministicHashScore(seed, b.external_id),
      );
    picked.push(...inGroup.slice(0, group.targetCount));
  }

  return picked;
}

/**
 * Deterministic proportional stratified sample across all Santa Clara County cities
 * (used for Wave 0 cross-county canary validation before launching full Waves 1-3).
 */
export function sampleStratifiedCanary<T extends CleanSeedRestaurant>(
  restaurants: T[],
  targetCount: number,
  seed = 'scc-canary-v1',
): T[] {
  if (targetCount <= 0 || restaurants.length <= targetCount) {
    return [...restaurants];
  }

  const byCity = new Map<string, T[]>();
  for (const r of restaurants) {
    const city = r.city || 'UNKNOWN';
    let arr = byCity.get(city);
    if (!arr) {
      arr = [];
      byCity.set(city, arr);
    }
    arr.push(r);
  }

  // Deterministic order inside each city bucket
  for (const arr of byCity.values()) {
    arr.sort(
      (a, b) =>
        deterministicHashScore(seed, a.external_id) -
        deterministicHashScore(seed, b.external_id),
    );
  }

  const total = restaurants.length;
  const picked: T[] = [];
  const pickedIds = new Set<string>();
  const cities = [...byCity.keys()].sort();

  // First pass: proportional quota per city (at least 1 for cities with >= 5 restaurants)
  for (const city of cities) {
    const arr = byCity.get(city)!;
    const rawQuota = Math.floor((arr.length / total) * targetCount);
    const quota = Math.min(arr.length, rawQuota > 0 ? rawQuota : arr.length >= 5 ? 1 : 0);
    for (let i = 0; i < quota && picked.length < targetCount; i++) {
      picked.push(arr[i]);
      pickedIds.add(arr[i].external_id);
    }
  }

  // Second pass: fill remainder deterministically across remaining restaurants
  if (picked.length < targetCount) {
    const remaining = restaurants
      .filter((r) => !pickedIds.has(r.external_id))
      .sort(
        (a, b) =>
          deterministicHashScore(`${seed}:rem`, a.external_id) -
          deterministicHashScore(`${seed}:rem`, b.external_id),
      );
    for (const r of remaining) {
      if (picked.length >= targetCount) break;
      picked.push(r);
    }
  }

  return picked;
}
