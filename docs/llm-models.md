# Modèles LLM

**Relevé du 2026-05-08, non revérifié depuis.** Tester un modèle avant de s'y fier, puis mettre à jour la date.

API : `https://integrate.api.nvidia.com/v1/chat/completions` (compatible OpenAI).
Les modèles par défaut sont définis dans `matcher/job_fit_analyzer.py` et `matcher/ensemble_runner.py`, et remplaçables par `NVIDIA_MODEL`, `NVIDIA_ENSEMBLE_SCORERS` et `NVIDIA_ENSEMBLE_SYNTHESIZER`.

| Modèle | État | Notes |
|---|---|---|
| `meta/llama-4-maverick-17b-128e-instruct` | Actif : modèle seul et scorer de l'ensemble | 6 à 16 s, JSON propre, raisonnement mince |
| `moonshotai/kimi-k2.6` | Actif : scorer de l'ensemble | Remplace `kimi-k2-instruct`. JSON parfois invalide : le scorer est ignoré et la synthèse continue |
| `nvidia/llama-3.3-nemotron-super-49b-v1.5` | Actif : scorer et synthétiseur | 50 à 68 s. Exige `nvext: {"thinking": "on"}`. Réponse dans `message.content` |
| `moonshotai/kimi-k2-instruct` | Mort (HTTP 410) | |
| `deepseek-ai/deepseek-v3.2` | Mort (HTTP 410) | |
| `deepseek-ai/deepseek-v4-flash` | Retiré | Timeouts sur les entrées de 16k |
| `mistralai/mistral-large-3-675b-instruct-2512` | Non utilisé | Rejette `cache_control`, à retirer du message système |

`.env.example` et certains scripts `benchmark*.py` citent encore des modèles morts ou retirés. Ne pas en recopier les valeurs.
