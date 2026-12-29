import { useState } from 'react';
import { defineClientPlugin } from '@lody/plugin-sdk/client';

export default defineClientPlugin((client) => {
  client.messages.renderBlock({
    id: 'test.selection',
    languages: ['test-items'],
    Component: ({ code }) => {
      const [selected, setSelected] = useState('');
      return (
        <div>
          {code
            .split('\n')
            .filter(Boolean)
            .map((item) => (
              <button
                key={item}
                data-selected={selected === item}
                onClick={() => setSelected(item)}
              >
                {item}
              </button>
            ))}
        </div>
      );
    },
  });
});
