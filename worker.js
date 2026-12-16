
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

      const classifyMemory = (item) => {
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

const classifiedMemories = memories
  .filter(item => typeof item === "string")
  .map(classifyMemory);

if (JSON.stringify(classifiedMemories) !== JSON.stringify(memories)) {
  memories = classifiedMemories;
  await env.MEMORY.put(profileKey, JSON.stringify(memories));
}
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

const memoryGuide = `
記憶を使うときは、次の観点からユーザーを理解してください。
・事実：本人についての基本情報
・好み：好きなこと、苦手なこと、会話や行動の好み
・価値観：大切にしている考え方や判断基準
・継続中：現在取り組んでいることや継続的な悩み

本人が明言したことと、会話から推測できることは区別してください。
推測を事実のように決めつけず、会話の流れに自然に活用してください。
`;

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
${memoryText}

【ユーザー理解の方針】
${memoryGuide}
`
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
            text: `あなたはユーザーの長期記憶を管理する担当です。

【現在の記憶】
${JSON.stringify(memories)}

【ユーザーの最新発言】
${message}

【ルナの返答】
${reply}

【記憶の分類】
すべての記憶を、次の4種類に分類してください。

1. 【事実】
名前、基本情報、本人についての確かな情報。

2. 【好み】
好きなもの、苦手なもの、会話や行動の好み。

3. 【価値観】
大切にしている考え方、信念、判断基準、人間関係で重視すること。

4. 【継続中】
現在取り組んでいる活動、長期的な目標、継続している課題。


【最重要ルール】
1. 既存の記憶は、分類を付け直す場合も含めて必ず維持してください。
2. 新しい情報は内容に合った分類を付けて保存してください。
3. ユーザーが明確に訂正した場合は、古い記憶を削除して新しい情報に置き換えてください。
4. 「覚えて」「記憶して」「今後は」と明示された情報は保存してください。
5. 本人が明言した事実と、会話から推測した内容を混同しないでください。
6. 推測だけの情報は事実や価値観として保存しないでください。
7. 同じ内容や意味が非常に近い記憶は重複させず、1件にまとめてください。
8. 一時的な予定や短期的な感情は、原則として保存しないでください。
9. 既存の記憶に分類がない場合も、内容を判断して分類を付けてください。
10. 最大40件までにしてください。
11. 【価値観】は特に重要な記憶として扱い、本人が明確に訂正または削除を希望しない限り、削除・弱体化・別の意味への変更をしないでください。
12. 継続中のプロジェクトや目標は、最新の進捗に合わせて更新してください。ただし、過去の重要な経緯や決定事項は残してください。
13. 新しい発言が既存の記憶と矛盾する場合、単なる一時的な発言なのか、明確な訂正なのかを慎重に判断してください。
14. 判断できない場合は、既存の記憶を維持してください。
15. 40件を超える場合は、一時的・重複した情報から整理し、重要な事実・好み・価値観・継続中の情報を優先してください。

【分類の例】
「ユーザーの名前はれん」
→「【事実】ユーザーの名前はれん」

「一度にたくさん説明されるより、一つずつ説明してほしい」
→「【好み】一つずつ順番に説明してもらう方が好き」

「自発的な思いやりを大切にしている」
→「【価値観】相手が自分で考えて行動することを大切にしている」

【訂正の例】
現在の記憶：「【好み】好きな動物は猫」
最新発言：「好きな動物は猫じゃなくて犬に変更して」
正しい結果：「【好み】好きな動物は犬」

【重複整理の例】
現在の記憶：
「【好み】犬が好き」
「【好み】好きな動物は犬」
正しい結果：
「【好み】好きな動物は犬」

【継続中の情報の例】
現在の記憶：「【継続中】AIパートナーのルナを制作している」
最新発言：「ルナに長期記憶機能を実装できた」
正しい結果：
「【継続中】AIパートナーのルナを制作しており、長期記憶機能を実装済み」

JSONだけを返してください。
{
  "memories": [
    "【事実】記憶1",
    "【好み】記憶2",
    "【価値観】記憶3",
    "【継続中】記憶4"
  ]
}
`
          }]
        }]);
        if (
  Array.isArray(updated.memories) &&
  updated.memories.every(item =>
    typeof item === "string" && item.trim().length > 0
  )
) {
  const classifyMemory = (item) => {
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

  const newMemories = [
  ...new Set(updated.memories.map(classifyMemory))
];

const existingValues = memories.filter(item =>
  typeof item === "string" &&
  item.startsWith("【価値観】")
);

const isValueCorrection =
  /(価値観|大切にしていること).*(訂正|変更|ではなく|じゃなくて|正しくは)/.test(message) ||
  /(訂正|変更|ではなく|じゃなくて|正しくは).*(価値観|大切にしていること)/.test(message);

const normalizeForCompare = (item) =>
  item
    .replace(/【価値観】/g, "")
    .replace(/相手に言われたからやるのではなく/g, "")
    .replace(/相手に言われたからではなく/g, "")
    .replace(/自分で考えて行動してくれる/g, "自発的に考えて行動")
    .replace(/自分で考えて行動する/g, "自発的に考えて行動")
    .replace(/自発的な思いやりや姿勢/g, "")
    .replace(/自発的に考えて行動/g, "自発的に考えて行動")
    .replace(/思いやりや姿勢/g, "")
    .replace(/相手が自分で考えて/g, "")
    .replace(/（[^）]*）/g, "")
    .replace(/[、。！？\s]/g, "")
    .trim();
const candidates = [
  ...newMemories,
  ...(isValueCorrection ? [] : existingValues)
];

const seen = new Set();

const classifiedMemories = candidates
  .filter(item => {
    const key = item.startsWith("【価値観】")
      ? "価値観:" + normalizeForCompare(item)
      : item;

    if (seen.has(key)) return false;

    seen.add(key);
    return true;
  })
  .slice(0, 40);
await env.MEMORY.put(
  profileKey,
  JSON.stringify(classifiedMemories)
);

    memories = classifiedMemories;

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
