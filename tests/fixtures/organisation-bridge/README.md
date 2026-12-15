# Organisation bridge fixture (BUG-506)

A cut of the planning.data.gov.uk local-authority bulk file,
captured 15 Dec 2026, plus the ONSPD local-authority-district
(LAD) names lookup for the cut's districts.

- `local-authority.csv`: 12 rows — the 8 current authorities
  the golden homes and the Article 4 fake gate care about
  (Adur, Braintree, Epsom and Ewell, Hackney, Kingston upon
  Thames, Newham, Oxford, Tower Hamlets), Barnsley and
  Sheffield (the April 2025 code reissue: their platform
  rows carry the old district codes E08000016/E08000019),
  one current non-district row (Essex County Council, type
  CTY) to prove non-districts are excluded, plus one ended
  row (Allerdale, ended 2023-03-31) to prove ended rows are
  excluded.
- `lad-names.csv`: the ONSPD LAD code → LAD name lookup for
  those districts, in the spelling postcode_cache files
  (the directory council name). Barnsley and Sheffield are
  listed under their NEW codes (E08000038/E08000039), as the
  April 2025 ONSPD lookup carries them. The bridge joins on
  the district code, never on the platform's own name
  ("London Borough of Hackney" is not the directory's
  "Hackney").
- `fixture.json`: the capture date (the file carries no
  edition date; the retrieval date is the source date).

Expected filing: 10 bridge rows — every current district
maps. The ended Allerdale row and the Essex county-council
row file nothing.
