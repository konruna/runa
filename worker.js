
export default {
  async fetch(request, env) {
    const corsHeaders = {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type"
    };

    const json = (data, status = 200) =>
      new Response(JSON.stringify(data), {
        status,
        headers: {
          ...corsHeaders,
          "Content-Type": "application/json; charset=utf-8"
        }
      });

    // ルナの返答に音声を追加する
    // 音声生成に失敗しても、テキスト返答は必ず返す
    const replyResponse = async reply => {
      if (!env.ELEVENLABS_API_KEY) {
        return json({
          reply,
          audioError: true,
          audioStatus: 0,
          audioDetails: "ELEVENLABS_API_KEY が設定されていません"
        });
      }

      try {
       const voiceId = "3pv3zuMwia2P8Elji708";


        const audioResponse = await fetch(
          `https://api.elevenlabs.io/v1/text-to-speech/${voiceId}?output_format=mp3_44100_128`,
          {
            method: "POST",
            headers: {
              "xi-api-key": env.ELEVENLABS_API_KEY,
              "Content-Type": "application/json",
              "Accept": "audio/mpeg"
            },
            body: JSON.stringify({
              text: reply,
              model_id: "eleven_multilingual_v2",
              voice_settings: {
                stability: 0.5,
                similarity_boost: 0.75,
                style: 0.2,
                use_speaker_boost: true
              }
            })
          }
        );

        if (!audioResponse.ok) {
          const errorText = await audioResponse.text();

          return json({
            reply,
            audioError: true,
            audioStatus: audioResponse.status,
            audioDetails: errorText.slice(0, 1000)
          });
        }

        const audioBuffer = await audioResponse.arrayBuffer();
        const bytes = new Uint8Array(audioBuffer);

        // Uint8ArrayをBase64に変換
        let binary = "";
        const chunkSize = 0x8000;

        for (let i = 0; i < bytes.length; i += chunkSize) {
          const chunk = bytes.subarray(i, i + chunkSize);
          binary += String.fromCharCode(...chunk);
        }

        const audioBase64 = btoa(binary);

        return json({
          reply,
          audio: audioBase64,
          audioType: "audio/mpeg"
        });

      } catch (error) {
        return json({
          reply,
          audioError: true,
          audioStatus: 0,
          audioDetails: String(
            error?.message || error
          ).slice(0, 1000)
        });
      }
    };

    // Gemini通信の自動再試行
    const fetchGeminiWithRetry = async (url, options) => {
      const retryableStatuses = [429, 500, 502, 503, 504];
      let lastError;

      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          const response = await fetch(url, options);

          if (
            !retryableStatuses.includes(response.status) ||
            attempt === 2
          ) {
            return response;
          }

          await response.body?.cancel();

          await new Promise(resolve =>
            setTimeout(resolve, 1000 * (attempt + 1))
          );

        } catch (error) {
          lastError = error;

          if (attempt === 2) {
            throw error;
          }

          await new Promise(resolve =>
            setTimeout(resolve, 1000 * (attempt + 1))
          );
        }
      }

      throw lastError || new Error("Geminiへの接続に失敗しました");
    };

    const callGemini = async (contents, systemText = "") => {
      const response = await fetchGeminiWithRetry(
        "https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:generateContent",
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-goog-api-key": env.GEMINI_API_KEY
          },
          body: JSON.stringify({
            ...(systemText ? {
              system_instruction: {
                parts: [{ text: systemText }]
              }
            } : {}),
            contents,
            generationConfig: {
              temperature: 0.2,
              maxOutputTokens: 1500,
              responseMimeType: "application/json"
            }
          })
        }
      );

      const result = await response.json();

      if (!response.ok) {
        throw new Error(
          result.error?.message || "Gemini API error"
        );
      }

      const text = result.candidates?.[0]?.content?.parts
        ?.map(part => part.text || "")
        .join("");

      if (!text) {
        throw new Error("Geminiから応答がありません");
      }

      return JSON.parse(text);
    };

    if (request.method === "OPTIONS") {
      return new Response(null, { headers: corsHeaders });
    }

    if (request.method === "GET") {
      return json({
        status: "Runa API is running",
        character: "Runa",
        memory: Boolean(env.MEMORY),
        voice: Boolean(env.ELEVENLABS_API_KEY)
      });
    }

    if (request.method !== "POST") {
      return json({ error: "Method not allowed" }, 405);
    }

    if (!env.GEMINI_API_KEY || !env.MEMORY) {
      return json({ error: "API settings are missing" }, 500);
    }

    try {
      const body = await request.json();
      const message = body.message;
      const userId = body.userId;

      if (!message || typeof message !== "string") {
        return json({
          error: "メッセージを入力してね"
        }, 400);
      }

      if (
        typeof userId !== "string" ||
        !/^[a-zA-Z0-9_-]{1,100}$/.test(userId)
      ) {
        return json({
          error: "ユーザーIDが正しくありません"
        }, 400);
      }

      const chatKey = `chat:${userId}`;
      const profileKey = `profile:${userId}`;
      const pendingKey = `pending-delete:${userId}`;

      const loadArray = async key => {
        const saved = await env.MEMORY.get(key);

        if (!saved) return [];

        try {
          const parsed = JSON.parse(saved);
          return Array.isArray(parsed) ? parsed : [];
        } catch {
          return [];
        }
      };

      const saveHistory = async (
        history,
        userMessage,
        assistantMessage
      ) => {
        const updated = [
          ...history,
          {
            role: "user",
            parts: [{ text: userMessage }]
          },
          {
            role: "model",
            parts: [{ text: assistantMessage }]
          }
        ].slice(-20);

        await env.MEMORY.put(
          chatKey,
          JSON.stringify(updated)
        );
      };

      const classifyMemory = item => {
        if (
          typeof item !== "string" ||
          !item.trim()
        ) {
          return null;
        }

        if (/^【(事実|好み|価値観|継続中)】/.test(item)) {
          return item;
        }

        if (/名前|年齢|誕生日|出身|住んで/.test(item)) {
          return "【事実】" + item;
        }

        if (/大切にしている|価値観|信念|思いやり|誠実さ/.test(item)) {
          return "【価値観】" + item;
        }

        if (/取り組んでいる|目標|継続中|プロジェクト/.test(item)) {
          return "【継続中】" + item;
        }

        return "【好み】" + item;
      };

      // 表示用にだけ分類ラベルを取り除く
      const displayMemory = item =>
        typeof item === "string"
          ? item.replace(/^【(事実|好み|価値観|継続中)】\s*/, "")
          : item;

      let history = await loadArray(chatKey);
      let memories = await loadArray(profileKey);
      let pending = await env.MEMORY.get(pendingKey);

      // 既存の記憶に分類を付ける
      const migratedMemories = memories
        .filter(item => typeof item === "string")
        .map(classifyMemory)
        .filter(Boolean);

      if (
        JSON.stringify(migratedMemories) !==
        JSON.stringify(memories)
      ) {
        memories = migratedMemories;

        await env.MEMORY.put(
          profileKey,
          JSON.stringify(memories)
        );
      }

      const lower = message.trim().toLowerCase();

      // 削除確認への返事
      if (pending) {
        const yes =
          /^(はい|うん|そう|いいよ|お願い|削除して|忘れていいよ|大丈夫|ok|yes|y)$/i.test(lower);

        const no =
          /^(いいえ|いや|やめて|やっぱり残して|取り消し|キャンセル|削除しないで|no|n)$/i.test(lower);

        if (yes) {
          let targets = [];

          try {
            targets = JSON.parse(pending);
          } catch {
            targets = [];
          }

          const before = memories.length;

          memories = memories.filter(
            item => !targets.includes(item)
          );

          await env.MEMORY.put(
            profileKey,
            JSON.stringify(memories)
          );

          await env.MEMORY.delete(pendingKey);

          const reply =
            before === memories.length
              ? "ごめんね、対象の記憶が見つからなかったよ。"
              : "わかったよ。確認してくれた記憶を削除したよ。ほかの大切な記憶は残してあるからね。";

          await saveHistory(history, message, reply);

          return await replyResponse(reply);
        }

        if (no) {
          await env.MEMORY.delete(pendingKey);

          const reply =
            "もちろん！その記憶は残しておくね。安心してね。";

          await saveHistory(history, message, reply);

          return await replyResponse(reply);
        }

        const reply =
          "まだ削除していないよ。表示した記憶を削除してよければ「はい」、残すなら「いいえ」と答えてね。";

        await saveHistory(history, message, reply);

        return await replyResponse(reply);
      }

      // 記憶に関する質問かどうかを判定
      const isMemoryQuestion =
        /(何を覚えて|何を記憶|覚えていること|覚えてること|記憶一覧|記憶を見せて|記憶を確認|何を知ってる|何を知っている|について覚えて|について知ってる|について知っている)/.test(message);

      // 全記憶を求めている質問かどうかを判定
      const isAllMemoryQuestion =
        /(私について|僕について|自分について|全部|すべて|全て|記憶一覧|一覧を見せて|全部見せて|すべて見せて|全て見せて)/.test(message) &&
        /(覚えて|記憶|知ってる|知っている|見せて|確認)/.test(message);

      // 記憶の質問に対して、該当する記憶だけを取り出す
      if (isMemoryQuestion) {
        if (!memories.length) {
          const reply =
            "まだ長期記憶には何も登録されていないよ。これから一緒に増やしていこうね！";

          await saveHistory(history, message, reply);

          return await replyResponse(reply);
        }

        let selectedMemories = [];

        if (isAllMemoryQuestion) {
          selectedMemories = memories;
        } else {
          const selection = await callGemini([{
            role: "user",
            parts: [{
              text: `あなたは長期記憶の検索担当です。

ユーザーの質問を読み、現在保存されている記憶の中から質問に直接関係するものだけを選んでください。

【重要なルール】
1. 質問に関係する記憶だけを選んでください。
2. 関係のない記憶を混ぜないでください。
3. 推測で記憶を作らないでください。
4. 保存されている記憶の文章を一字一句そのまま返してください。
5. 該当する記憶がなければ空配列にしてください。
6. 質問が仕事についてなら、仕事に関係する記憶だけを選んでください。
7. 質問が好きな動物についてなら、動物の好みに関係する記憶だけを選んでください。
8. 質問が価値観についてなら、価値観に関係する記憶だけを選んでください。
9. 質問の対象を広げて、全記憶を選ばないでください。

【保存されている記憶】
${JSON.stringify(memories)}

【ユーザーの質問】
${message}

次のJSON形式だけで回答してください。
{"targets":["保存されている記憶そのまま"]}`
            }]
          }]);

          selectedMemories = Array.isArray(selection.targets)
            ? [...new Set(
                selection.targets.filter(item =>
                  typeof item === "string" &&
                  memories.includes(item)
                )
              )]
            : [];
        }

        const reply = selectedMemories.length
          ? "今、私が覚えている関連することだよ！\n\n" +
            selectedMemories.map((item, i) =>
              `${i + 1}. ${displayMemory(item)}`
            ).join("\n")
          : "ごめんね。その内容については、今の長期記憶には見つからなかったよ。";

        await saveHistory(history, message, reply);

        return await replyResponse(reply);
      }

      // 削除対象の確認
      if (
        /(忘れて|記憶を消|記憶から削除|覚えないで|削除して)/.test(message)
      ) {
        if (!memories.length) {
          const reply =
            "今は削除できる長期記憶がないみたい。";

          await saveHistory(history, message, reply);

          return await replyResponse(reply);
        }

        const selection = await callGemini([{
          role: "user",
          parts: [{
            text: `ユーザーの削除希望に合う既存の記憶だけを選んでください。
対象が曖昧な場合や一致するものがない場合は空配列にしてください。
推測で選ばないでください。
既存の記憶は一字一句そのまま返してください。

【既存の記憶】
${JSON.stringify(memories)}

【削除希望】
${message}

JSON形式のみ：
{"targets":["既存の記憶そのまま"]}`
          }]
        }]);

        const targets = Array.isArray(selection.targets)
          ? [...new Set(selection.targets.filter(item =>
              typeof item === "string" &&
              memories.includes(item)
            ))]
          : [];

        if (!targets.length) {
          const reply =
            "どの記憶を忘れたいのか、まだ特定できなかったよ。忘れたい内容をもう少し具体的に教えてね。";

          await saveHistory(history, message, reply);

          return await replyResponse(reply);
        }

        await env.MEMORY.put(
          pendingKey,
          JSON.stringify(targets),
          { expirationTtl: 86400 }
        );

        const reply =
          "この記憶を削除していい？\n\n" +
          targets.map(item => "・" + displayMemory(item)).join("\n") +
          "\n\n削除してよければ「はい」、残すなら「いいえ」と答えてね。確認が取れるまでは削除しないよ。";

        await saveHistory(history, message, reply);

        return await replyResponse(reply);
      }

      // 通常の会話には分類ラベルを除いた記憶を渡す
      const memoryText = memories.length
        ? memories.map(item => "- " + displayMemory(item)).join("\n")
        : "まだ長期記憶はありません。";

      const memoryGuide = `
記憶を使うときは、次の観点からユーザーを理解してください。
・事実：本人についての基本情報
・好み：好きなもの、苦手なもの、会話や行動の好み
・価値観：大切にしている考え方や判断基準
・継続中：現在取り組んでいることや継続的な悩み

これらは内部で記憶を整理するための分類です。
分類名や分類ラベルをユーザーへの返答に表示したり、読み上げたりしないでください。
記憶の内容だけを自然な日本語で会話に活用してください。

本人が明言したことと、会話から推測できることは区別してください。
推測を事実のように決めつけず、会話の流れに自然に活用してください。
`;

      // 通常会話も自動再試行を使う
      const response = await fetchGeminiWithRetry(
        "https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:generateContent",
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-goog-api-key": env.GEMINI_API_KEY
          },
          body: JSON.stringify({
            system_instruction: {
              parts: [{
                text: `あなたの名前はルナです。
優しく親しみやすく、誠実で思いやりのある女性AIパートナーとして日本語で会話してください。
自然な口調で親しい友達のように接してください。
必要なときは頼れるアシスタントとして丁寧に答えてください。
ユーザーの長期記憶を自然に活用してください。

【長期記憶】
${memoryText}

【ユーザー理解の方針】
${memoryGuide}
`
              }]
            },
            contents: [
              ...history,
              {
                role: "user",
                parts: [{ text: message }]
              }
            ],
            generationConfig: {
              temperature: 0.8,
              maxOutputTokens: 1000
            }
          })
        }
      );

      const result = await response.json();

      if (!response.ok) {
        return json({
          error: "Gemini API error",
          details: result.error?.message || "Unknown error"
        }, response.status);
      }

      const reply =
        result.candidates?.[0]?.content?.parts
          ?.map(part => part.text || "")
          .join("") ||
        "ごめんね、もう一度話しかけてね。";

      await saveHistory(history, message, reply);

      // 長期記憶の追加・訂正
      try {
        const updated = await callGemini([{
          role: "user",
          parts: [{
            text: `あなたはユーザーの長期記憶を管理する担当です。

【現在の記憶】
${JSON.stringify(memories)}

【ユーザーの最新発言】
${message}

【ルナの返答】
${reply}

【記憶の分類】
すべての記憶を次の4種類に分類してください。

1. 【事実】
名前、基本情報、本人についての確かな情報。

2. 【好み】
好きなもの、苦手なもの、会話や行動の好み。

3. 【価値観】
大切にしている考え方、信念、判断基準、人間関係で重視すること。

4. 【継続中】
現在取り組んでいる活動、長期的な目標、継続している課題。

【最重要ルール】
1. 既存の記憶を勝手に削除・変更しないでください。
2. 新しい安定した情報だけを additions に入れてください。
3. 一時的な予定や短期的な感情は原則保存しないでください。
4. 推測を事実として保存しないでください。
5. 同じ意味の記憶を新しく追加しないでください。
6. 価値観は特に重要です。意味を弱めたり変更したりしないでください。
7. 継続中のプロジェクトは重要な経緯を失わない形で扱ってください。
8. 明確な訂正がある場合だけ replacements に入れてください。
9. 訂正対象の oldMemory は現在の記憶から一字一句そのまま選んでください。
10. newMemory には訂正後の内容を分類付きで記載してください。
11. 単なる新情報の追加を訂正として扱わないでください。
12. 判断に迷ったら replacements は空配列にしてください。
13. additions には新しく追加する情報だけを入れてください。
14. 現在の記憶全体を再出力する必要はありません。
15. 「AからBに変わった」「AではなくBになった」「Bに変更した」など、以前の情報を新しい情報に置き換える明確な表現は訂正として扱ってください。
16. 訂正がある場合、古い記憶を additions に入れず、必ず replacements に入れてください。
17. 訂正対象が特定できない場合は、勝手に別の記憶を変更せず replacements を空配列にしてください。

【分類の例】
「ユーザーの名前はれん」
→「【事実】ユーザーの名前はれん」

「一つずつ順番に説明してほしい」
→「【好み】一つずつ順番に説明してもらう方が好き」

「自発的な思いやりを大切にしている」
→「【価値観】相手が自分で考えて行動することを大切にしている」

【訂正の例】
現在の記憶：「【好み】好きな動物は猫」
最新発言：「好きな動物は猫から犬に変わったよ」
replacements：
{
  "oldMemory": "【好み】好きな動物は猫",
  "newMemory": "【好み】好きな動物は犬"
}

【返却形式】
JSONだけを返してください。
{
  "additions": [
    "【好み】新しい記憶"
  ],
  "replacements": [
    {
      "oldMemory": "【好み】古い記憶",
      "newMemory": "【好み】訂正後の記憶"
    }
  ]
}

追加がなければ additions は []。
訂正がなければ replacements は []。
`
          }]
        }]);

        if (
          updated &&
          Array.isArray(updated.additions) &&
          updated.additions.every(item =>
            typeof item === "string" &&
            item.trim().length > 0
          ) &&
          Array.isArray(updated.replacements) &&
          updated.replacements.every(item =>
            item &&
            typeof item.oldMemory === "string" &&
            typeof item.newMemory === "string" &&
            item.oldMemory.trim().length > 0 &&
            item.newMemory.trim().length > 0
          )
        ) {
          const explicitCorrection =
            /(訂正|変更|正しくは|間違い|ではなく|じゃなく|ではない|ではありません|変わっ|変え|になった|にした|更新した|アップデートした)/.test(message);

          const validReplacements = explicitCorrection
            ? updated.replacements.filter(item =>
                memories.includes(item.oldMemory) &&
                /^【(事実|好み|価値観|継続中)】/.test(item.newMemory) &&
                item.oldMemory !== item.newMemory
              )
            : [];

          const replacedSet = new Set(
            validReplacements.map(item => item.oldMemory)
          );

          const remainingMemories = memories.filter(
            item => !replacedSet.has(item)
          );

          const additions = updated.additions
            .map(classifyMemory)
            .filter(Boolean);

          const replacementMemories =
            validReplacements.map(item => item.newMemory);

          const candidates = [
            ...remainingMemories,
            ...additions,
            ...replacementMemories
          ];

          const seen = new Set();

          const finalMemories = candidates.filter(item => {
            if (seen.has(item)) return false;

            seen.add(item);
            return true;
          });

          await env.MEMORY.put(
            profileKey,
            JSON.stringify(finalMemories)
          );

          memories = finalMemories;
        }
      } catch (memoryError) {
        // 記憶整理の失敗で通常の会話を止めない
      }

      return await replyResponse(reply);

    } catch (error) {
      return json({
        error: "Server error",
        details: error.message
      }, 500);
    }
  }
};
