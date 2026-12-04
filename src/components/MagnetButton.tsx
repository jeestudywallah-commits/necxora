import React from 'react';
import Magnet from './Magnet';

interface MagnetButtonProps extends React.ButtonHTMLAttributes<HTMLButtonElement> {
  magnetPadding?: number;
  magnetStrength?: number;
  tilt?: number;
  scale?: number;
  spring?: { stiffness?: number; damping?: number; mass?: number };
  wrapperClassName?: string;
  innerClassName?: string;
}

export const MagnetButton: React.FC<MagnetButtonProps> = ({
  children,
  magnetPadding = 80,
  magnetStrength = 2,
  tilt = 5,
  scale = 1.02,
  spring,
  wrapperClassName,
  innerClassName,
  style,
  ...props
}) => {
  return (
    <Magnet
      padding={magnetPadding}
      magnetStrength={magnetStrength}
      tilt={tilt}
      scale={scale}
      spring={spring}
      wrapperClassName={wrapperClassName}
      innerClassName={innerClassName}
      style={style}
    >
      <button {...props}>{children}</button>
    </Magnet>
  );
};

export default MagnetButton;
