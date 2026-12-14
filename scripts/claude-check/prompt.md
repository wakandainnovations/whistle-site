Run the 12-hour leaderboard check. This is an unattended scheduled run: nobody can answer questions.

Scope: every film on the Whistle Race leaderboard ("All languages" view, built page at localhost:4322/race
or src/pages/race.astro's rules). Check posts copied into `mentions` in the last 12 hours: ids above the max
mention id recorded by the last check in memory, plus rows with collected_at in the last 12h (post_date alone
misses late-copied old posts). Also check anything archived for these films since the last check, and videos
newly judged 'no' in youtube_video_relevance whose comments were already archived.

Per film, check:
1. Relevance: other films with similar names, a sequel's or prequel's videos, songs, unrelated news, and
   foreign or generic uses of the title.
2. Who is posting: media, review, box-office and quote handles counted as viewers (→ news); cast, crew and
   studio (→ official); friends of the crew wishing them well (→ promo).
3. Campaigns: templated lines, foreign or out-of-state handles, bursts within minutes, release-day influencer
   pushes, and the same accounts on every video launch.
4. Sentiment: sarcasm and flop slang, reviewer chatter and review requests (→ 60), off-screen controversies (→ 60).

Do the judging yourself by reading the posts. Do NOT use aura-llm / AuraLLM for any of it.

Fix only clear-cut cases, the same way the earlier checks did: backup tables and CSVs first (named
<check>_backup_<YYYYMMDDHH>), one transaction, and archive moves only when the counts reconcile (no negatives).
Then run `npm run sync`, redo the crowd summaries for the films that changed (SUMMARY_FORCE=1 SUMMARY_ONLY=...),
and run `npm run build` in ~/work/whistle-site. Don't act on judgement calls: list them as open questions.
Never touch the code of the services, launchd jobs, or anything outside the Aura database and whistle-site data.

If nothing new arrived, say so briefly and change nothing.

Finish by writing a report to ~/Documents/work/space/reports/leaderboard-check-<YYYY-MM-DD-HH>.md. Include a
table of changes per film, scores and ranks before and after, the open questions, and the backup locations.
Save the new max mention id and anything notable to memory.
