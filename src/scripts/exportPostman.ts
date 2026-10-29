import fs from 'fs';
import path from 'path';
import { swaggerSpec } from '../config/swagger.js';

const exportCollection = async () => {
  try {
    const outputPath = path.resolve(process.cwd(), 'Insuraa-Lite.postman_collection.json');

    // Transform OpenAPI spec into Postman Collection 2.1 format
    const collection = {
      info: {
        name: 'Insuraa Lite API',
        description: 'Auto-generated Postman collection for Insuraa Lite backend.',
        schema: 'https://schema.getpostman.com/json/collection/v2.1.0/collection.json',
      },
      variable: [
        {
          key: 'baseUrl',
          value: 'http://localhost:5000/api',
          type: 'string',
        },
        {
          key: 'accessToken',
          value: '',
          type: 'string',
        },
      ],
      auth: {
        type: 'bearer',
        bearer: [
          {
            key: 'token',
            value: '{{accessToken}}',
            type: 'string',
          },
        ],
      },
      item: Object.entries(swaggerSpec.tags).map(([_, tagObj]) => {
        const tagName = tagObj.name;

        // Collect matching endpoints for this tag
        const items: unknown[] = [];

        Object.entries(swaggerSpec.paths).forEach(([pathStr, methods]) => {
          Object.entries(methods).forEach(([method, def]: [string, any]) => {
            if (def.tags && def.tags.includes(tagName)) {
              const urlParts = pathStr.replace(/^\//, '').split('/');
              const queryParams = (def.parameters || [])
                .filter((p: any) => p.in === 'query')
                .map((p: any) => ({
                  key: p.name,
                  value: p.schema?.default ? String(p.schema.default) : '',
                  description: p.description || '',
                  disabled: !p.required,
                }));

              let body: any = undefined;
              if (def.requestBody?.content?.['application/json']?.schema) {
                const schemaRef = def.requestBody.content['application/json'].schema.$ref;
                let exampleBody: any = {};
                if (schemaRef) {
                  const schemaName = schemaRef.split('/').pop();
                  const targetSchema = (swaggerSpec.components.schemas as any)[schemaName];
                  if (targetSchema?.properties) {
                    Object.entries(targetSchema.properties).forEach(([prop, val]: [string, any]) => {
                      exampleBody[prop] = val.example !== undefined ? val.example : '';
                    });
                  }
                } else if (def.requestBody.content['application/json'].schema.properties) {
                  Object.entries(def.requestBody.content['application/json'].schema.properties).forEach(
                    ([prop, val]: [string, any]) => {
                      exampleBody[prop] = val.example !== undefined ? val.example : '';
                    }
                  );
                }

                body = {
                  mode: 'raw',
                  raw: JSON.stringify(exampleBody, null, 2),
                  options: {
                    raw: {
                      language: 'json',
                    },
                  },
                };
              }

              // Auto token-saver script for login & register
              let event: any = undefined;
              if (pathStr === '/v1/auth/login' || pathStr === '/v1/auth/register') {
                event = [
                  {
                    listen: 'test',
                    script: {
                      exec: [
                        'var jsonData = pm.response.json();',
                        'if (jsonData.success && jsonData.data && jsonData.data.tokens) {',
                        "    pm.collectionVariables.set('accessToken', jsonData.data.tokens.accessToken);",
                        "    console.log('✅ Access Token automatically saved to collection variable!');",
                        '}',
                      ],
                      type: 'text/javascript',
                    },
                  },
                ];
              }

              items.push({
                name: def.summary || `${method.toUpperCase()} ${pathStr}`,
                request: {
                  method: method.toUpperCase(),
                  header: [
                    {
                      key: 'Content-Type',
                      value: 'application/json',
                    },
                  ],
                  url: {
                    raw: `{{baseUrl}}${pathStr}`,
                    host: ['{{baseUrl}}'],
                    path: urlParts,
                    query: queryParams.length > 0 ? queryParams : undefined,
                  },
                  description: def.description || def.summary,
                  body,
                },
                event,
              });
            }
          });
        });

        return {
          name: tagName,
          description: tagObj.description,
          item: items,
        };
      }),
    };

    fs.writeFileSync(outputPath, JSON.stringify(collection, null, 2), 'utf-8');
    console.log(`✅ Postman Collection exported successfully to:\n   ${outputPath}`);
  } catch (error) {
    console.error('❌ Failed to export Postman collection:', error);
  }
};

exportCollection();

