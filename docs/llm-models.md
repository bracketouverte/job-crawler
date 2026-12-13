# Modèles LLM

**Relevé du 2026-12-13, d'après les logs de la V1.** Les trois modèles par défaut de l'ensemble sont morts : toute analyse échoue avec `All scorers failed`. Dernière analyse réussie : 2026-07-28. Tester un modèle avant de s'y fier, puis mettre à jour la date.

API : `https://integrate.api.nvidia.com/v1/chat/completions` (compatible OpenAI).
Les modèles par défaut sont définis dans `matcher/job_fit_analyzer.py` et `matcher/ensemble_runner.py`, et remplaçables par `NVIDIA_MODEL`, `NVIDIA_ENSEMBLE_SCORERS` et `NVIDIA_ENSEMBLE_SYNTHESIZER`.

| Modèle | État | Notes |
|---|---|---|
| `meta/llama-4-maverick-17b-128e-instruct` | Mort (HTTP 410 depuis le 2026-07-28) | Modèle seul et scorer par défaut, à remplacer |
| `moonshotai/kimi-k2.6` | Mort (HTTP 404 dès juillet 2026, puis 410) | Scorer par défaut, à remplacer |
| `nvidia/llama-3.3-nemotron-super-49b-v1.5` | Mort (HTTP 410, constaté le 2026-10-29) | Scorer et synthétiseur par défaut, à remplacer. Exigeait `nvext: {"thinking": "on"}` |
| `moonshotai/kimi-k2-instruct` | Mort (HTTP 410) | |
| `deepseek-ai/deepseek-v3.2` | Mort (HTTP 410) | |
| `deepseek-ai/deepseek-v4-flash` | Retiré | Timeouts sur les entrées de 16k |
| `mistralai/mistral-large-3-675b-instruct-2512` | Non utilisé | Rejette `cache_control`, à retirer du message système |

`.env.example` et certains scripts `benchmark*.py` citent encore des modèles morts ou retirés. Ne pas en recopier les valeurs.
