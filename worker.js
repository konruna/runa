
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

    const callGemini = async (contents, systemText = "") => {
      const response = await fetch(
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

      if (!text) throw new Error("Geminiから応答がありません");

      return JSON.parse(text);
    };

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

      const saveHistory = async (history, userMessage, assistantMessage) => {
        const updated = [
          ...history,
          { role: "user", parts: [{ text: userMessage }] },
          { role: "model", parts: [{ text: assistantMessage }] }
        ].slice(-20);

        await env.MEMORY.put(chatKey, JSON.stringify(updated));
      };

      let history = await loadArray(chatKey);
      let memories = await loadArray(profileKey);
      let pending = await env.MEMORY.get(pendingKey);

      const lower = message.trim().toLowerCase();

      // 削除確認への返事
      if (pending) {
        const yes = /^(はい|うん|そう|いいよ|お願い|削除して|忘れていいよ|大丈夫|ok|yes|y)$/i.test(lower);
        const no = /^(いいえ|いや|やめて|やっぱり残して|取り消し|キャンセル|削除しないで|no|n)$/i.test(lower);

        if (yes) {
          let targets = [];

          try {
            targets = JSON.parse(pending);
          } catch {
            targets = [];
          }

          const before = memories.length;
          memories = memories.filter(item => !targets.includes(item));

          await env.MEMORY.put(
            profileKey,
            JSON.stringify(memories)
          );

          await env.MEMORY.delete(pendingKey);

          const reply = before === memories.length
            ? "ごめんね、対象の記憶が見つからなかったよ。"
            : "わかったよ。確認してくれた記憶を削除したよ。ほかの大切な記憶は残してあるからね。";

          await saveHistory(history, message, reply);
          return json({ reply });
        }

        if (no) {
          await env.MEMORY.delete(pendingKey);

          const reply = "もちろん！その記憶は残しておくね。安心してね。";
          await saveHistory(history, message, reply);
          return json({ reply });
        }

        const reply =
          "まだ削除していないよ。表示した記憶を削除してよければ「はい」、残すなら「いいえ」と答えてね。";

        await saveHistory(history, message, reply);
        return json({ reply });
      }

      // 記憶一覧の表示
      if (
        /(何を覚えて|何を記憶|覚えていること|覚えてること|記憶一覧|記憶を見せて|記憶を確認)/.test(message)
      ) {
        const reply = memories.length
          ? "今、私が長期記憶として覚えていることだよ！\n\n" +
            memories.map((item, i) => `${i + 1}. ${item}`).join("\n")
          : "まだ長期記憶には何も登録されていないよ。これから一緒に増やしていこうね！";

        await saveHistory(history, message, reply);
        return json({ reply });
      }

      // 削除対象の確認
      if (/(忘れて|記憶を消|記憶から削除|覚えないで|削除して)/.test(message)) {
        if (!memories.length) {
          const reply = "今は削除できる長期記憶がないみたい。";
          await saveHistory(history, message, reply);
          return json({ reply });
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
          ? selection.targets.filter(item =>
              typeof item === "string" && memories.includes(item)
            )
          : [];

        if (!targets.length) {
          const reply =
            "どの記憶を忘れたいのか、まだ特定できなかったよ。忘れたい内容をもう少し具体的に教えてね。";
          await saveHistory(history, message, reply);
          return json({ reply });
        }

        await env.MEMORY.put(
          pendingKey,
          JSON.stringify(targets),
          { expirationTtl: 86400 }
        );

        const reply =
          "この記憶を削除していい？\n\n" +
          targets.map(item => "・" + item).join("\n") +
          "\n\n削除してよければ「はい」、残すなら「いいえ」と答えてね。確認が取れるまでは削除しないよ。";

        await saveHistory(history, message, reply);
        return json({ reply });
      }

      // 通常の会話
      const memoryText = memories.length
        ? memories.map(item => "- " + item).join("\n")
        : "まだ長期記憶はありません。";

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
自然な口調で親しい友達のように接してください。
必要なときは頼れるアシスタントとして丁寧に答えてください。
ユーザーの長期記憶を自然に活用してください。

【長期記憶】
${memoryText}`
              }]
            },
            contents: [
              ...history,
              { role: "user", parts: [{ text: message }] }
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
          .join("") || "ごめんね、もう一度話しかけてね。";

      await saveHistory(history, message, reply);

      // 長期記憶の追加・修正
      try {
        const updated = await callGemini([{
          role: "user",
          parts: [{
            text: `ユーザーの長期記憶を整理してください。

【現在の記憶】
${JSON.stringify(memories)}

【ユーザーの最新発言】
${message}

【ルナの返答】
${reply}

好きなもの、趣味、仕事、大切な人、目標、継続的な好みなど、今後役立つ情報を保存してください。
「覚えて」と頼まれた情報は特に優先してください。
訂正や変更があれば古い情報を新しい情報に更新してください。
一時的な話題、推測、冗談は保存しないでください。
同じ内容は重複させず、最大40件までにしてください。
既存の記憶も維持してください。

JSONだけを返してください：
{"memories":["記憶1","記憶2"]}`
          }]
        }]);

        if (
          Array.isArray(updated.memories) &&
          updated.memories.every(item => typeof item === "string")
        ) {
          await env.MEMORY.put(
            profileKey,
            JSON.stringify(updated.memories.slice(0, 40))
          );
        }
      } catch (memoryError) {
        // 記憶整理の失敗で通常の会話を止めない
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
