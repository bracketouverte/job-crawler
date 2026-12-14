# Dates des offres

- `posted_at` indique la date de publication fournie par la source. Elle peut manquer, notamment pour BambooHR et iCIMS.
- `first_seen_at` conserve le `fetched_at` du relevé qui a créé la ligne du catalogue.
- `last_seen_at` reprend le `fetched_at` du dernier relevé où l’offre figurait encore en ligne.

La première observation est fiable pour les lignes créées à partir du déploiement du 2026-12-14. Auparavant, le crawler copiait la date de publication lorsqu’elle était disponible. La première observation réelle de ces offres est perdue. Les relevés suivants ne modifient pas leur `first_seen_at`.

Le filtre d’ancienneté, le tri du flux et les recherches sauvegardées utilisent `COALESCE(posted_at, first_seen_at)`. Le badge indique la date retenue avec « Posted » ou « First seen ». Le survol affiche les trois dates. Si la publication manque, le viewer ne la remplace ni par `updated_at` ni par `first_seen_at` dans les données envoyées au modèle.
