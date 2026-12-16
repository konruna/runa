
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

    if (request.method === "OPTIONS") {
      return new Response(null, { headers: corsHeaders });
    }

    if (request.method === "GET") {
      return json({
        status: "Runa API is running",
        character: "Runa",
        memory: Boolean(env.MEMORY)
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
        return json({ error: "メッセージを入力してね" }, 400);
      }

      if (
        typeof userId !== "string" ||
        !/^[a-zA-Z0-9_-]{1,100}$/.test(userId)
      ) {
        return json({ error: "ユーザーIDが正しくありません" }, 400);
      }

      const chatKey = `chat:${userId}`;
      const profileKey = `profile:${userId}`;

      // 会話履歴を読み込む
      let history = [];
      const savedHistory = await env.MEMORY.get(chatKey);

      if (savedHistory) {
        try {
          const parsed = JSON.parse(savedHistory);
          if (Array.isArray(parsed)) history = parsed;
        } catch {
          history = [];
        }
      }

      // 長期記憶を読み込む
      let memories = [];
      const savedMemories = await env.MEMORY.get(profileKey);

      if (savedMemories) {
        try {
          const parsed = JSON.parse(savedMemories);
          if (Array.isArray(parsed)) memories = parsed;
        } catch {
          memories = [];
        }
      }

      const memoryText = memories.length
        ? memories.map(item => "- " + item).join("\n")
        : "まだ登録されている長期記憶はありません。";

      const contents = [
        ...history,
        {
          role: "user",
          parts: [{ text: message }]
        }
      ];

      // ルナの通常の会話
      const response = await fetch(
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
自然な口調で、親しい友達のように接しながら、必要なときは頼れるアシスタントとして丁寧に答えてください。
過去の会話と長期記憶を踏まえて、自然に話してください。
長期記憶にある情報を必要なときに活用してください。

【現在の長期記憶】
${memoryText}`
              }]
            },
            contents,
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
          .join("") || "ごめんね、もう一度話しかけてね。";

      // 会話履歴を保存
      const updatedHistory = [
        ...contents,
        {
          role: "model",
          parts: [{ text: reply }]
        }
      ].slice(-20);

      await env.MEMORY.put(
        chatKey,
        JSON.stringify(updatedHistory)
      );

      // 長期記憶を自動整理する
      try {
        const memoryResponse = await fetch(
          "https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:generateContent",
          {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "x-goog-api-key": env.GEMINI_API_KEY
            },
            body: JSON.stringify({
              contents: [{
                role: "user",
                parts: [{
                  text: `あなたはAIパートナーの長期記憶を整理する係です。

以下の既存の記憶と最新の会話を確認してください。

【既存の長期記憶】
${JSON.stringify(memories)}

【今回のユーザーの発言】
${message}

【ルナの返答】
${reply}

ユーザーについて、今後の会話に役立つ長期的な情報だけを記憶してください。
例：好きなもの、趣味、仕事、目標、大切な人、継続している予定や好み。

一時的な話題、推測、冗談、確実でない情報は保存しないでください。
既存の記憶と重複する情報はまとめてください。
矛盾する新情報があれば、新しい発言を優先してください。
最大40件までにしてください。

必ず次の形式のJSONだけを返してください。
{"memories":["記憶1","記憶2"]}

情報がなければ既存の記憶を維持してください。`
                }]
              }],
              generationConfig: {
                temperature: 0.2,
                maxOutputTokens: 1500,
                responseMimeType: "application/json"
              }
            })
          }
        );

        if (memoryResponse.ok) {
          const memoryResult = await memoryResponse.json();
          const memoryTextResult =
            memoryResult.candidates?.[0]?.content?.parts
              ?.map(part => part.text || "")
              .join("");

          if (memoryTextResult) {
            const parsedMemory = JSON.parse(memoryTextResult);

            if (
              parsedMemory &&
              Array.isArray(parsedMemory.memories) &&
              parsedMemory.memories.every(item => typeof item === "string")
            ) {
              await env.MEMORY.put(
                profileKey,
                JSON.stringify(parsedMemory.memories.slice(0, 40))
              );
            }
          }
        }
      } catch (memoryError) {
        // 長期記憶の保存に失敗しても通常の会話は続ける
      }

      return json({ reply });

    } catch (error) {
      return json({
        error: "Server error",
        details: error.message
      }, 500);
    }
  }
};
