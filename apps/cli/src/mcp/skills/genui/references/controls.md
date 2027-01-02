# Interactive Controls Reference

All controls wrap `@lody/ui` primitives and use direct value callbacks (`onChange` receives the new value, never a React DOM `ChangeEvent`).

Shared option type:
```ts
type ControlOption =
  | string
  | number
  | { value: string | number; label?: string; disabled?: boolean };
```

## `SegmentedControl`
```ts
interface SegmentedControlProps {
  options: ControlOption[]; // returns null if empty
  value?: string | number;
  onChange?: (next: string | number) => void;
  size?: 'mini' | 'small' | 'medium' | 'large'; // default 'small'
  block?: boolean; // stretch full width
  disabled?: boolean;
}
```

## `Slider`
```ts
interface SliderProps {
  value?: number; // defaults to min
  onChange?: (next: number) => void;
  min?: number; // default 0
  max?: number; // default 100
  step?: number; // default 1
  label?: string;
  unit?: string; // alias for valueSuffix
  valuePrefix?: string;
  valueSuffix?: string;
  showValue?: boolean; // default true
  disabled?: boolean;
}
```

## `NumberField`
```ts
interface NumberFieldProps {
  value?: number | null;
  onChange?: (next: number) => void;
  min?: number;
  max?: number;
  step?: number; // default 1, must be > 0
  label?: string;
  size?: 'small' | 'medium' | 'large'; // default 'small'
  disabled?: boolean;
}
```

## `Select`
```ts
interface SelectProps {
  options: ControlOption[];
  value?: string | number | null;
  onChange?: (next: string | number | null) => void;
  label?: string;
  placeholder?: string;
  disabled?: boolean;
}
```

## `RadioGroup` & `Radio`
`RadioGroup` renders choices from `options`, `<Radio>` children, or both.
```ts
interface RadioGroupProps {
  options?: ControlOption[];
  value?: string | number;
  onChange?: (next: string | number) => void;
  direction?: 'col' | 'row'; // default 'col'
  label?: string;
  disabled?: boolean;
  children?: ReactNode; // <Radio> elements
}

interface RadioProps {
  value: string | number;
  label?: string;
  disabled?: boolean;
  children?: ReactNode; // overrides label
}
```

## `Checkbox` & `Switch`
```ts
interface ToggleProps {
  checked?: boolean;
  onChange?: (checked: boolean) => void;
  label?: string;
  disabled?: boolean;
  children?: ReactNode; // clickable label content; overrides label
}
```

## `Input` & `Textarea`
```ts
interface InputProps {
  value?: string | number;
  onChange?: (next: string | number) => void; // number (or '' when empty) if type === 'number'
  onSubmit?: (current: string | number) => void; // fires on Enter (non-IME)
  label?: string;
  type?: 'text' | 'number' | 'search' | 'email' | 'date' | 'time'; // default 'text'
  placeholder?: string;
  disabled?: boolean;
}

interface TextareaProps {
  value?: string;
  onChange?: (next: string) => void;
  label?: string;
  placeholder?: string;
  rows?: number; // clamped 2..12, default 3
  disabled?: boolean;
}
```

## `DateRangePicker`
Controlled ISO (`YYYY-MM-DD`) date and range selector using UTC calendar math (first click sets `start = end`, second click completes the ordered `{ start, end, days }` range):
```ts
interface DateRangeValue {
  start: string; // 'YYYY-MM-DD'
  end: string; // 'YYYY-MM-DD' (>= start)
  days: number; // inclusive day count (>= 1)
}

interface DateRangePickerProps {
  start?: string; // 'YYYY-MM-DD' (alias: value)
  end?: string; // 'YYYY-MM-DD'
  onChange?: (next: DateRangeValue) => void;
  min?: string; // 'YYYY-MM-DD' lower bound
  max?: string; // 'YYYY-MM-DD' upper bound
  label?: string;
  placeholder?: string;
  presets?: Array<{ label: string; start: string; end: string }>;
  defaultMonth?: string; // 'YYYY-MM'
  inline?: boolean; // default false (Popover trigger); true mounts month grid inline
  disabled?: boolean;
  span?: number;
}
```

## `Button`
```ts
interface ButtonProps {
  onClick?: () => void;
  variant?: 'secondary' | 'primary' | 'ghost' | 'solid' | 'destructive' | 'link'; // default 'secondary'
  size?: 'mini' | 'small' | 'medium' | 'large'; // default 'medium'
  block?: boolean; // width: 100%
  disabled?: boolean;
  children?: ReactNode;
}
```
