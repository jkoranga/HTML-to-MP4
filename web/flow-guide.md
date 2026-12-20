# Google Flow Assistant

Open Google Flow in the app menu. Use a current Chrome browser with WebCodecs over HTTPS. This helper makes no generation API calls and receives no Google credentials. Generation and sign-in take place at Google Flow in a separate tab. The channel review checkbox records your confirmation for this plan only. The channel crawl and semantic comparison are separate agent steps.

Load a JSON array and the matching narration file. Each scene needs 0.1–8 seconds. The total must match the audio within 60 ms. For example

    [{"hi":"ये पुल ज़िंदा है!","seconds":2,"prompt":"Living root bridge, Meghalaya, vertical 9:16","continue":false},
     {"hi":"ज़रा नीचे देखिए।","seconds":2,"prompt":"Tilt down to the roots.","continue":true}]

Generate enough footage to cover each trimmed scene. Import in order and save the clean PNG for linked shots. Upload it to Flow as the first frame. The last sampled frame uses the same center crop and timestamp as export. Keep the original downloads because mobile browsers can discard background tabs. Reimport files if needed.

Export runs locally in the foreground. Allow time for frame seeking. The output uses H.264 with AAC where supported or Opus. Save the MP4 before opening YouTube upload, verify the channel and select Private. No automatic upload occurs.
