
export default {
  async fetch(request, env) {
    const corsHeaders = {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type"
    };

    if (request.method === "OPTIONS") {
      return new Response(null, { headers: corsHeaders });
    }

    const json = (data, status = 200) =>
      new Response(JSON.stringify(data), {
        status,
        headers: {
          ...corsHeaders,
          "Content-Type": "application/json; charset=utf-8"
        }
      });

    if (request.method === "GET") {
      return json({
        status: "Runa API is running",
        character: "Runa"
      });
    }

    if (request.method !== "POST") {
      return json({ error: "Method not allowed" }, 405);
    }

    if (!env.GEMINI_API_KEY) {
      return json({ error: "API key is not configured" }, 500);
    }

    try {
      const body = await request.json();
      const message = body.message;

      if (!message || typeof message !== "string") {
        return json({ error: "メッセージを入力してね" }, 400);
      }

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
                text: "あなたの名前はルナです。優しく親しみやすく、誠実で思いやりのある女性AIパートナーとして日本語で会話してください。自然な口調で、親しい友達のように接しながら、必要なときは頼れるアシスタントとして丁寧に答えてください。"
              }]
            },
            contents: [{
              role: "user",
              parts: [{ text: message }]
            }],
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

      return json({ reply });

    } catch (error) {
      return json({
        error: "Server error",
        details: error.message
      }, 500);
    }
  }
};

// Runa deployment trigger
