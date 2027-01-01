import { createContext, useContext } from 'react';

export const FirstAnswerWaiting = createContext(true);
export const FirstAnswerSettled = createContext<(() => void) | undefined>(undefined);

/** Keep lower-priority prompts from appearing just to be replaced by this one. */
export const useWaitsForFirstAnswer = () => useContext(FirstAnswerWaiting);
